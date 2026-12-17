-- Isolated smoke checks. The transaction rolls back every fixture.
begin;
do $$
declare
  provider text := gen_random_uuid()::text;
  lid uuid; intro uuid; service uuid; apt uuid; task uuid; report uuid;
  appointment_date date := date_trunc('week',now())::date + 14;
begin
  insert into experts(expert_id,name) values(provider,'Demo') ;
  insert into lead_submissions(full_name,work_email,location) values('Alex','Alex@example.test','Nassau') returning id into lid;
  insert into introduction_requests(expert_id,expert_name,lead_id,lead_name,lead_email,request_key)
    values(provider,'Demo',lid,'Alex','alex@example.test',lid||':'||provider) returning id into intro;
  insert into suspicious_lead_reports(expert_id,introduction_request_id,lead_id,reason)
    values(provider,intro,lid,'other') returning id into report;
  update suspicious_lead_reports set status='actioned',review_outcome='Customer restricted' where id=report;
  assert exists(select from customer_restrictions where email='alex@example.test' and report_id=report);
  update suspicious_lead_reports set review_outcome='Restriction lifted' where id=report;
  assert not exists(select from customer_restrictions where report_id=report);
  insert into service_menu_items(expert_id,name,price,duration_minutes,bookable) values(provider,'Haircut',25,45,true) returning id into service;
  insert into availability_blocks(expert_id,starts_on,ends_on,starts_at,ends_at) values(provider,appointment_date,appointment_date,'11:00','12:00');
  begin
    insert into bookings(expert_id,customer_name,scheduled_on,starts_at,duration_minutes,source) values(provider,'Demo',appointment_date,'10:30',45,'smartlink');
    raise exception 'Blocked time allowed';
  exception when exclusion_violation then null; end;
  begin
    insert into bookings(expert_id,customer_name,scheduled_on,starts_at,duration_minutes,source) values(provider,'Demo',appointment_date,'08:30',45,'smartlink');
    raise exception 'Outside hours allowed';
  exception when exclusion_violation then null; end;
  insert into bookings(expert_id,customer_name,customer_email,service_name,service_menu_item_id,scheduled_on,starts_at,duration_minutes,source,lead_id,introduction_request_id)
    values(provider,'Alex','alex@example.test','Haircut',service,appointment_date,'09:00',45,'smartlink',lid,intro) returning id into apt;
  assert not exists(select from jobs where expert_id=provider);
  begin
    insert into bookings(expert_id,customer_name,scheduled_on,starts_at,duration_minutes,source,allow_overlap) values(provider,'Kim',appointment_date,'09:30',45,'manual',true);
    raise exception 'Overlap allowed';
  exception when exclusion_violation then null; end;
  insert into bookings(expert_id,customer_name,scheduled_on,starts_at,duration_minutes,source) values(provider,'Kim',appointment_date,'09:45',30,'manual');
  update bookings set status='confirmed' where id=apt returning job_id into task;
  assert exists(select from jobs where id=task and source='smartlink' and agreed_price=25 and quotation_id is null);
  assert exists(select from customers where expert_id=provider and first_introduction_request_id=intro);
  assert exists(select from introduction_requests where id=intro and status='accepted');
  update jobs set status='in_progress' where id=task;
  update jobs set status='scheduled' where id=task;
  assert exists(select from jobs where id=task and work_started_at is not null);
  update jobs set status='provider_completed',actual_completion_date=appointment_date where id=task;
  assert exists(select from bookings where id=apt and status='completed');
  insert into job_completion_confirmations(job_id,verification_method,outcome) values(task,'email_code','completed_satisfactorily');
  assert exists(select from jobs where id=task and status='customer_confirmed');
  assert (select count(*) from jobs where expert_id=provider)=1;
  assert (select count(*) from pipeline_stage_events where subject_id=intro and to_stage='accepted')=1;
  begin
    insert into job_completion_confirmations(job_id,verification_method,outcome) values(task,'telephone','not_completed');
    raise exception 'Settled job was changed';
  exception when unique_violation then null; end;
  assert exists(select from jobs where id=task and status='customer_confirmed');

  insert into lead_submissions(full_name,work_email,location,lead_tier)
    values('Sam','sam@example.test','Nassau','premium') returning id into lid;
  begin
    perform request_service_appointment(provider,service,lid,'sam@example.test',appointment_date,'11:00',45);
    raise exception 'Blocked booking saved';
  exception when exclusion_violation then null; end;
  assert not exists(select from introduction_requests where lead_id=lid);
  perform request_service_appointment(provider,service,lid,'sam@example.test',appointment_date,'13:00',45);
  select id into strict intro from introduction_requests where lead_id=lid and billable and expert_tier='basic';
  assert exists(select from pipeline_stage_events where subject_id=intro and to_stage='submitted');
  begin
    perform request_service_appointment(provider,service,lid,'sam@example.test',appointment_date,'14:00',45);
    raise exception 'Second pending booking allowed';
  exception when unique_violation then null; end;
  update introduction_requests set status='accepted' where id=intro;
  assert exists(select from customers where expert_id=provider and first_introduction_request_id=intro);
  assert (select count(*) from jobs where expert_id=provider)=1;
  update bookings set status='confirmed' where introduction_request_id=intro returning job_id into task;
  assert (select count(*) from customers where expert_id=provider and email='sam@example.test')=1;
  assert (select count(*) from jobs where introduction_request_id=intro)=1;
  update jobs set status='cancelled' where id=task;
  assert exists(select from bookings where job_id=task and status='cancelled');
end; $$;
rollback;
