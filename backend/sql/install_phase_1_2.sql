-- Run once after the existing Business Hub, calendar and trust installers. Safe to repeat.
begin;
alter table customer_email_verifications add column if not exists proof_hash text;
alter table introduction_requests add column if not exists request_key text;
create unique index if not exists intro_request_key on introduction_requests(request_key);
create table if not exists customer_restrictions (
  report_id uuid primary key references suspicious_lead_reports(id) on delete cascade,
  email text not null, restricted_at timestamptz default now()
);
create index if not exists restricted_email on customer_restrictions(email);
create or replace function sync_customer_restriction() returns trigger language plpgsql as $$
begin
  if new.status='actioned' and new.review_outcome='Customer restricted' then
    insert into customer_restrictions(report_id,email) values (new.id,
      (select lower(trim(work_email)) from lead_submissions where id=new.lead_id))
      on conflict(report_id) do nothing;
  elsif new.review_outcome='Restriction lifted' then
    delete from customer_restrictions where report_id=new.id;
  end if;
  return new;
end; $$;
drop trigger if exists apply_customer_review on suspicious_lead_reports;
create trigger apply_customer_review after update of review_outcome on suspicious_lead_reports
  for each row execute function sync_customer_restriction();
insert into customer_restrictions(report_id,email)
  select r.id,lower(trim(l.work_email)) from suspicious_lead_reports r join lead_submissions l on r.lead_id=l.id
  where r.status='actioned' and r.review_outcome='Customer restricted' on conflict do nothing;
alter table jobs add column if not exists work_started_at timestamptz;
update jobs j set work_started_at=coalesce((select min(created_at) from pipeline_stage_events
  where subject_type='job' and subject_id=j.id and to_stage in ('in_progress','delayed')),j.updated_at)
where work_started_at is null and (status in ('in_progress','delayed') or exists
  (select 1 from pipeline_stage_events where subject_type='job' and subject_id=j.id and to_stage in ('in_progress','delayed')));
create or replace function remember_work_start() returns trigger language plpgsql as $$
begin
  if new.status in ('in_progress','delayed') then new.work_started_at=coalesce(new.work_started_at,now()); end if;
  return new;
end; $$;
drop trigger if exists remember_start on jobs;
create trigger remember_start before insert or update of status on jobs for each row execute function remember_work_start();
-- A telephone decision and a customer reply cannot both settle the same job.
create or replace function settle_customer_confirmation() returns trigger language plpgsql as $$
begin
  update jobs set status=case when new.outcome='completed_satisfactorily' then 'customer_confirmed' else 'disputed' end,
    updated_at=now() where id=new.job_id and status='provider_completed';
  if not found then raise exception 'Job is no longer awaiting confirmation' using errcode='23505'; end if;
  return new;
end; $$;
drop trigger if exists settle_customer_confirmation on job_completion_confirmations;
create trigger settle_customer_confirmation before insert on job_completion_confirmations for each row execute function settle_customer_confirmation();
alter table quotations alter column validity_days type numeric using validity_days::numeric;
insert into suggested_charges(category,label,sort_order)
select category,label,position from (values
  ('Makeup artist',array['Full glam','Semi-glam','Bridal makeup','Lashes','Early morning appointment','Travel / gas','Touch-ups']),
  ('Photographer',array['Photography session','Hourly rate','Editing','Additional photographs','Travel'])
) as groups(category,labels) cross join lateral unnest(labels) with ordinality as lines(label,position)
on conflict(category,label) do nothing;
alter table bookings add column if not exists introduction_request_id uuid references introduction_requests(id) on delete set null;
alter table bookings add column if not exists customer_reminded_at timestamptz;
alter table bookings add column if not exists provider_reminded_at timestamptz;
alter table bookings add column if not exists allow_overlap boolean not null default false;
create unique index if not exists one_open_time_request on bookings(introduction_request_id)
  where introduction_request_id is not null and status='pending';

-- Both calendar confirmations and ordinary introductions use the same customer record.
create or replace function ensure_introduction_customer(p_intro uuid) returns uuid language plpgsql as $$
declare customer uuid;
begin
  insert into customers(expert_id,full_name,email,phone,source,first_lead_id,first_introduction_request_id)
    select expert_id,lead_name,lower(trim(lead_email)),lead_phone,'smartlink',lead_id,id
    from introduction_requests where id=p_intro and status='accepted'
    on conflict(expert_id,lower(btrim(email))) where email is not null do update set
      is_archived=false, first_lead_id=coalesce(customers.first_lead_id,excluded.first_lead_id),
      first_introduction_request_id=coalesce(customers.first_introduction_request_id,excluded.first_introduction_request_id)
    returning id into customer;
  return customer;
end; $$;
create or replace function on_introduction_accepted() returns trigger language plpgsql as $$
begin
  perform ensure_introduction_customer(new.id);
  return new;
end; $$;
drop trigger if exists create_introduction_customer on introduction_requests;
create trigger create_introduction_customer after update of status on introduction_requests
  for each row when (new.status='accepted' and old.status is distinct from new.status)
  execute function on_introduction_accepted();

-- Serialize changes for a provider/day, including concurrent requests from two browsers.
create or replace function guard_booking_slot() returns trigger language plpgsql as $$
declare
  closes time; opens time; end_time time; open_day boolean;
  local_now timestamp := now() at time zone 'America/Nassau';
  num integer; price numeric; customer uuid; prior_stage text;
begin
  if new.status not in ('pending','confirmed') then return new; end if;
  perform pg_advisory_xact_lock(hashtext(new.expert_id), new.scheduled_on - date '2000-01-01');
  if exists (select 1 from bookings b where b.expert_id=new.expert_id and b.id<>new.id
      and b.scheduled_on=new.scheduled_on and b.status in ('pending','confirmed')
      and (not new.allow_overlap or new.source='smartlink' or b.source='smartlink')
      and new.scheduled_on+b.starts_at < new.scheduled_on+new.starts_at+make_interval(mins=>new.duration_minutes)
      and new.scheduled_on+new.starts_at < b.scheduled_on+b.starts_at+make_interval(mins=>b.duration_minutes)) then
    raise exception 'Appointment overlaps' using errcode='23P01';
  end if;
  if new.source <> 'smartlink' then return new; end if;
  select h.opens_at,h.closes_at,h.is_open into opens,closes,open_day from provider_working_hours h
    where h.expert_id=new.expert_id and h.weekday=extract(dow from new.scheduled_on);
  if not found then
    opens:='09:00'; closes:='17:00'; open_day:=extract(dow from new.scheduled_on) between 1 and 5;
  end if;
  end_time:=new.starts_at+make_interval(mins=>new.duration_minutes);
  if not open_day or new.scheduled_on+new.starts_at<=local_now or new.starts_at<opens or end_time>closes
    or new.scheduled_on+new.starts_at+make_interval(mins=>new.duration_minutes)>new.scheduled_on+closes
    or exists(select 1 from availability_blocks b where b.expert_id=new.expert_id and new.scheduled_on between b.starts_on and b.ends_on
      and (b.starts_at is null or (new.starts_at<b.ends_at and end_time>b.starts_at))) then
    raise exception 'Appointment unavailable' using errcode='23P01';
  end if;
  if new.status='confirmed' and new.job_id is null then
    select status into prior_stage from introduction_requests where id=new.introduction_request_id and expert_id=new.expert_id
      and lead_id=new.lead_id and lower(trim(lead_email))=lower(trim(new.customer_email))
      and status in ('submitted','pending','more_info','accepted') for update;
    if not found then raise exception 'Introduction unavailable' using errcode='23P01'; end if;
    if prior_stage <> 'accepted' then
      update introduction_requests set status='accepted' where id=new.introduction_request_id;
      insert into pipeline_stage_events(subject_type,subject_id,expert_id,lead_id,from_stage,to_stage,actor_type)
        values ('introduction_request',new.introduction_request_id,new.expert_id,new.lead_id,prior_stage,'accepted','expert');
    end if;
    select id into customer from customers where expert_id=new.expert_id and lower(trim(email))=lower(trim(new.customer_email));
    if customer is null then customer := ensure_introduction_customer(new.introduction_request_id); end if;
    new.customer_id:=customer;
    select s.price into price from service_menu_items s where s.id=new.service_menu_item_id and s.expert_id=new.expert_id and pricing_mode='fixed';
    num:=next_document_number(new.expert_id,'job');
    insert into jobs(expert_id,job_number,reference,customer_id,customer_name,customer_email,customer_phone,lead_id,introduction_request_id,
      service_menu_item_id,job_name,source,status,agreed_price,expected_completion_date,original_expected_completion_date)
    values(new.expert_id,num,'JOB-'||lpad(num::text,greatest(4,length(num::text)),'0'),customer,new.customer_name,new.customer_email,new.customer_phone,
      new.lead_id,new.introduction_request_id,new.service_menu_item_id,coalesce(new.service_name,'Appointment'),'smartlink','scheduled',price,new.scheduled_on,new.scheduled_on)
    returning id into new.job_id;
    insert into pipeline_stage_events(subject_type,subject_id,expert_id,lead_id,to_stage,actor_type,source)
      values ('job',new.job_id,new.expert_id,new.lead_id,'scheduled','expert','booking_confirmation');
  end if;
  return new;
end; $$;
drop trigger if exists check_booking_slot on bookings;
create trigger check_booking_slot before insert or update of status,scheduled_on,starts_at,duration_minutes on bookings
  for each row execute function guard_booking_slot();

create or replace function sync_job_booking() returns trigger language plpgsql as $$
begin
  if new.status in ('cancelled','provider_completed','customer_confirmed','disputed','unverifiable') then
    update bookings set status=case when new.status='cancelled' then 'cancelled' else 'completed' end, updated_at=now()
      where job_id=new.id and status in ('pending','confirmed');
  end if;
  return new;
end; $$;
drop trigger if exists job_booking_status on jobs;
create trigger job_booking_status after update of status on jobs for each row execute function sync_job_booking();
-- Existing jobs keep the recorded dates. New jobs start the seven-day clock when reported.
alter table jobs add column if not exists completion_requested_at timestamptz;
alter table jobs add column if not exists completion_email_sent_at timestamptz;
alter table jobs add column if not exists unverifiable_email_pending boolean not null default false;
update job_monitoring_settings set required_phone_attempts=2 where required_phone_attempts<2;
insert into scheduled_tasks(task_key,interval_seconds) values('job_customer_mail',900) on conflict do nothing;
-- A conflict rolls back both the booking and a newly submitted introduction.
create or replace function request_service_appointment(p_expert text, p_service uuid, p_lead uuid,
    p_email text, p_date date, p_time time, p_duration integer) returns jsonb language plpgsql as $$
declare
  lead lead_submissions%rowtype; provider experts%rowtype; service service_menu_items%rowtype;
  intro introduction_requests%rowtype; created boolean := false;
begin
  select * into strict lead from lead_submissions where id=p_lead and lower(trim(work_email))=p_email;
  select * into strict provider from experts where expert_id=p_expert;
  select * into strict service from service_menu_items where id=p_service and expert_id=p_expert
    and is_active and bookable and coalesce(duration_minutes,60)=p_duration for share;
  if exists(select from customer_restrictions where email=p_email) then
    raise exception 'Request on hold' using errcode='42501';
  end if;
  select * into intro from introduction_requests where lead_id=p_lead and expert_id=p_expert
    order by created_at desc limit 1 for update;
  if not found then
    insert into introduction_requests(request_key,lead_id,assessment_id,expert_id,expert_name,lead_name,lead_email,lead_phone,
        service_ids,service_names,category,urgency_level,budget_preference,billable,lead_tier,expert_tier)
      values(p_lead||':'||p_expert,p_lead,lead.assessment_id,p_expert,provider.name,lead.full_name,p_email,lead.phone_number,
        array[p_service::text],array[service.name],lead.selected_category,lead.urgency_preference,lead.budget_preference,
        lead.lead_tier='premium',lead.lead_tier,case provider.tier when 'featured' then 'featured' when 'verified' then 'premium' else 'basic' end)
      on conflict(request_key) do nothing returning * into intro;
    if found then
      created := true;
      insert into pipeline_stage_events(subject_type,subject_id,expert_id,lead_id,to_stage,actor_type)
        values ('introduction_request',intro.id,p_expert,p_lead,'submitted','customer');
    else
      select * into strict intro from introduction_requests where request_key=p_lead||':'||p_expert for update;
    end if;
  end if;
  if intro.status not in ('submitted','pending','more_info','accepted') or exists(
    select from bookings where introduction_request_id=intro.id and status in ('pending','confirmed')) then
    raise exception 'Introduction already handled' using errcode='23505';
  end if;
  insert into bookings(expert_id,lead_id,introduction_request_id,customer_name,customer_email,customer_phone,
    service_menu_item_id,service_name,scheduled_on,starts_at,duration_minutes,status,source)
  values(p_expert,p_lead,intro.id,lead.full_name,p_email,lead.phone_number,p_service,service.name,p_date,p_time,p_duration,'pending','smartlink');
  return jsonb_build_object('created',created,'tier',intro.expert_tier);
end; $$;

-- Only the backend can submit appointments or access private records directly.
revoke execute on function request_service_appointment(text,uuid,uuid,text,date,time,integer) from public;
revoke execute on function ensure_introduction_customer(uuid) from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated'] loop
    if exists(select from pg_roles where rolname=role_name) then
      execute format('revoke all on customer_email_verifications, customer_restrictions, suspicious_lead_reports,
        bookings, availability_blocks, provider_working_hours, customers, secure_links, secure_link_access,
        jobs, job_completion_confirmations, job_admin_notes, job_verification_attempts, job_monitoring_events,
        job_date_revisions, invoices, invoice_payments, quotations, quotation_versions, quotation_templates,
        saved_line_items, quickcost_estimates, introduction_requests, lead_submissions, notification_preferences,
        support_tickets, support_ticket_messages, customer_satisfaction_surveys, provider_followup_surveys,
        provider_survey_invitations, review_tokens, pipeline_stage_events from %I',role_name);
      execute format('revoke execute on function request_service_appointment(text,uuid,uuid,text,date,time,integer), ensure_introduction_customer(uuid) from %I',role_name);
    end if;
  end loop;
  if exists(select from pg_roles where rolname='service_role') then
    grant execute on function request_service_appointment(text,uuid,uuid,text,date,time,integer), ensure_introduction_customer(uuid) to service_role;
    grant all on customer_restrictions to service_role;
  end if;
end; $$;
commit;
