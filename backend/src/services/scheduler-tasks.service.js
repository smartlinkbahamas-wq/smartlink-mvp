const { requireSupabase } = require("../utils/supabase-guard");
const { register } = require("./scheduler.service");
const { sendMail, isMailConfigured } = require("./mail.service");
const { formatAmount } = require("../utils/money");

/**
 * What the scheduler actually runs.
 *
 * Kept separate from the runner so the runner has no opinion about the work,
 * and a new timed feature is a registration rather than an edit to the loop.
 *
 * Every handler returns a short string describing what it did. That string is
 * stored on the task row and shown by /api/health/scheduler, because "3
 * reminders sent" answers "is this working" and "last ran at 14:02" does not.
 */

const EXPIRY_WARNING_DAYS = 3;
const BATCH_LIMIT = 50;

function formatDate(value) {
  if (!value) return "soon";
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + "T12:00:00" : value);
  return Number.isNaN(date.getTime())
    ? "soon"
    : date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

/**
 * Tells a provider their quotation is about to expire.
 *
 * One reminder per quotation, tracked by expiry_reminder_sent_at. Without that
 * column this would email the same provider about the same document every
 * hour, which is exactly the reminder fatigue that makes people mute
 * everything.
 *
 * The marker is written BEFORE the email is sent. If the send fails the
 * provider misses one reminder; if the order were reversed, a crash between
 * send and marker would email them again next tick, and repeatedly.
 */
async function quotationExpiryReminders() {
  const supabase = requireSupabase();
  const horizon = new Date(Date.now() + EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const { data: quotations, error } = await supabase
    .from("quotations")
    .select("id, expert_id, reference, job_name, customer_name, total, currency, valid_until")
    .eq("status", "sent")
    .is("expiry_reminder_sent_at", null)
    .not("valid_until", "is", null)
    .lte("valid_until", horizon)
    .gte("valid_until", new Date().toISOString())
    .limit(BATCH_LIMIT);

  if (error) throw new Error(`could not read quotations: ${error.message}`);
  if (!quotations || quotations.length === 0) return null;

  // One lookup for every provider in the batch, rather than one per quotation.
  const expertIds = [...new Set(quotations.map((q) => q.expert_id))];
  const { data: experts } = await supabase
    .from("experts")
    .select("expert_id, name, business_email, business_name")
    .in("expert_id", expertIds);

  const { data: links } = await supabase
    .from("expert_user_links")
    .select("expert_id, user_id")
    .in("expert_id", expertIds);

  const userIds = (links || []).map((l) => l.user_id).filter(Boolean);
  const { data: users } = userIds.length
    ? await supabase.from("user_profiles").select("user_id, email").in("user_id", userIds)
    : { data: [] };

  const emailByUserId = new Map((users || []).map((u) => [u.user_id, u.email]));
  const userIdByExpert = new Map((links || []).map((l) => [l.expert_id, l.user_id]));
  const expertsById = new Map((experts || []).map((e) => [e.expert_id, e]));

  let sent = 0;
  let skipped = 0;

  for (const quotation of quotations) {
    const expert = expertsById.get(quotation.expert_id);
    // The provider's business email if they set one, otherwise their login
    // address. A reminder is worth sending to whichever we actually have.
    const to =
      expert?.business_email || emailByUserId.get(userIdByExpert.get(quotation.expert_id));

    if (!to) {
      // Marked anyway: without an address this will never be sendable, and
      // leaving it unmarked means re-attempting it every hour forever.
      await supabase
        .from("quotations")
        .update({ expiry_reminder_sent_at: new Date().toISOString() })
        .eq("id", quotation.id);
      skipped += 1;
      continue;
    }

    await supabase
      .from("quotations")
      .update({ expiry_reminder_sent_at: new Date().toISOString() })
      .eq("id", quotation.id);

    const amount = formatAmount(quotation.total, quotation.currency);
    const expires = formatDate(quotation.valid_until);

    await sendMail({
      to,
      subject: `${quotation.reference} expires on ${expires}`,
      text: `Your quotation ${quotation.reference} for ${quotation.customer_name} (${amount}) expires on ${expires} and has not been answered. You can extend it or send a revision from your SmartLink dashboard.`,
      html: `
        <p>Your quotation <strong>${quotation.reference}</strong> for
        <strong>${quotation.customer_name}</strong> &mdash; ${amount} &mdash; expires on
        <strong>${expires}</strong> and has not been answered yet.</p>
        <p>You can extend the validity or send a revision from your Quotations page.</p>
        <p style="color:#6B7280;font-size:13px;">Job: ${quotation.job_name}</p>`,
    });

    sent += 1;
  }

  return `${sent} expiry reminder(s) sent${skipped ? `, ${skipped} with no address` : ""}`;
}

/**
 * One consolidated email per provider per day, for those who chose the daily
 * summary rather than immediate alerts.
 *
 * "Due today" is decided per provider from daily_summary_last_sent_at, not by
 * the tick. That is why the task can run every 15 minutes harmlessly: it sends
 * to whoever has not had one in 24 hours and ignores everyone else.
 */
async function dailyLeadSummary() {
  const supabase = requireSupabase();

  const { data: preferences, error } = await supabase
    .from("notification_preferences")
    .select("expert_id, daily_summary_last_sent_at")
    .eq("lead_alerts", "daily_summary");

  if (error) throw new Error(`could not read notification preferences: ${error.message}`);
  if (!preferences || preferences.length === 0) return null;

  const through = new Date().toISOString();
  const dayAgo = Date.parse(through) - 86400000;
  const due = preferences.filter(
    (pref) =>
      !pref.daily_summary_last_sent_at ||
      new Date(pref.daily_summary_last_sent_at).getTime() <= dayAgo,
  );

  if (due.length === 0) return null;

  // Checked after working out who is due, so the reason for not sending is
  // accurate rather than "nobody was due".
  if (!isMailConfigured()) {
    throw new Error("mail is not configured, so no summaries could be sent");
  }

  const expertIds = due.map((pref) => pref.expert_id);

  const { data: experts } = await supabase
    .from("experts")
    .select("expert_id, name, business_email")
    .in("expert_id", expertIds);

  const { data: links } = await supabase
    .from("expert_user_links")
    .select("expert_id, user_id")
    .in("expert_id", expertIds);

  const userIds = (links || []).map((l) => l.user_id).filter(Boolean);
  const { data: users } = userIds.length
    ? await supabase.from("user_profiles").select("user_id, email").in("user_id", userIds)
    : { data: [] };

  const emailByUserId = new Map((users || []).map((u) => [u.user_id, u.email]));
  const userIdByExpert = new Map((links || []).map((l) => [l.expert_id, l.user_id]));
  const expertsById = new Map((experts || []).map((e) => [e.expert_id, e]));

  // Read half-open intervals from each provider's last successful run. A late
  // scheduler tick must not lose leads submitted between the two windows.
  const starts = new Map(due.map(pref => [pref.expert_id,
    pref.daily_summary_last_sent_at || new Date(dayAgo).toISOString()]));
  const earliest = new Date(Math.min(...Array.from(starts.values(), Date.parse))).toISOString();
  const byExpert = new Map();
  let cursor;
  for (;;) {
    let query = supabase.from("introduction_requests").select("id,expert_id,created_at")
      .in("expert_id", expertIds).gte("created_at", earliest).lt("created_at", through)
      .order("id").limit(500);
    if (cursor) query = query.gt("id", cursor);
    const {data, error} = await query;
    if (error) throw error;
    for (const request of data) {
      if (Date.parse(request.created_at) < Date.parse(starts.get(request.expert_id))) continue;
      byExpert.set(request.expert_id, (byExpert.get(request.expert_id) || 0) + 1);
    }
    if (data.length < 500) break;
    cursor = data.at(-1).id;
  }

  async function advance(expertId) {
    const {error} = await supabase.from("notification_preferences")
      .update({ daily_summary_last_sent_at: through }).eq("expert_id", expertId).eq("lead_alerts", "daily_summary");
    if (error) throw error;
  }

  let sent = 0;
  let quiet = 0;

  for (const pref of due) {
    const count = byExpert.get(pref.expert_id) || 0;

    // Nothing came in, so nothing is sent -- but the timestamp still moves, or
    // this provider would be re-evaluated every tick for the rest of the day.
    // An empty "you have 0 new leads" email every day is how a summary becomes
    // something people filter out.
    if (!count) {
      await advance(pref.expert_id);
      quiet += 1;
      continue;
    }

    const expert = expertsById.get(pref.expert_id);
    const to = expert?.business_email || emailByUserId.get(userIdByExpert.get(pref.expert_id));

    if (!to) continue;
    const delivery = await sendMail({
      to,
      subject: `${count} new ${count === 1 ? "opportunity" : "opportunities"} on SmartLink`,
      text: `You have ${count} new ${count === 1 ? "opportunity" : "opportunities"} in your daily SmartLink summary. Open your Opportunities page to review them.`,
      html: `
        <p>You have <strong>${count} new ${count === 1 ? "opportunity" : "opportunities"}</strong>
        in your daily summary.</p>
        <p>Open your Opportunities page to review and respond to them.</p>
        <p style="color:#6B7280;font-size:13px;">You are receiving one summary a day because that
        is your notification setting. You can switch to immediate alerts, or off, under
        Notifications.</p>`,
    });

    if (!delivery.sent) continue;
    await advance(pref.expert_id);
    sent += 1;
  }

  if (sent === 0 && quiet > 0) return `${quiet} provider(s) had no new opportunities`;
  return `${sent} daily summary email(s) sent${quiet ? `, ${quiet} had nothing to report` : ""}`;
}


/**
 * Reminds both sides about tomorrow's appointments.
 *
 * Mark each recipient separately so a failed send can be retried without
 * sending a second copy to the other person.
 */
async function appointmentReminders() {
  const supabase = requireSupabase();

  // Tomorrow, in the provider's local terms. Bookings are stored as local date
  // and clock time, so the comparison is a plain date rather than an instant.
  const today = require("./appointment-request.service").currentLocalTime().slice(0,10);
  const tomorrow = new Date(Date.parse(today + "T12:00:00Z") + 86400000).toISOString().slice(0,10);

  const { data: bookings, error } = await supabase
    .from("bookings")
    .select("id, expert_id, customer_name, customer_email, service_name, scheduled_on, starts_at, customer_reminded_at, provider_reminded_at, updated_at")
    .eq("status", "confirmed")
    .eq("scheduled_on", tomorrow)
    .is("reminder_sent_at", null)
    .order("starts_at");

  if (error) {
    // The calendar may not be installed on this environment yet, which is not
    // an error worth recording against the task.
    if (error.code === "42P01" || /schema cache/i.test(error.message || "")) return null;
    throw new Error(`could not read bookings: ${error.message}`);
  }
  if (!bookings || bookings.length === 0) return null;

  const expertIds = [...new Set(bookings.map((b) => b.expert_id))];
  const { data: experts } = await supabase
    .from("experts")
    .select("expert_id, name, business_name, business_email")
    .in("expert_id", expertIds);
  const expertsById = new Map((experts || []).map((e) => [e.expert_id, e]));

  let customerEmails = 0;
  let providerEmails = 0;

  for (const booking of bookings) {
    const sent = {};
    const now = new Date().toISOString();
    const expert = expertsById.get(booking.expert_id);
    const businessName = expert?.business_name || expert?.name || "your provider";
    const time = String(booking.starts_at).slice(0, 5);
    const service = booking.service_name ? ` for ${booking.service_name}` : "";

    if (booking.customer_email && !booking.customer_reminded_at) {
      const delivery = await sendMail({
        to: booking.customer_email,
        subject: `Reminder: your appointment with ${businessName} tomorrow at ${time}`,
        text: `This is a reminder of your appointment${service} with ${businessName} tomorrow, ${formatDate(booking.scheduled_on)}, at ${time}. If you need to change it, contact them directly.`,
      });
      if (delivery.sent) {
        sent.customer_reminded_at = now;
        customerEmails += 1;
      }
    }
    if (!booking.provider_reminded_at) {
      const delivered = await require("./notice.service").notifyProvider(booking.expert_id,
        "Tomorrow at " + time + ": " + booking.customer_name,
        "Reminder: you have " + booking.customer_name + service + " tomorrow, " + formatDate(booking.scheduled_on) + ", at " + time + ".");
      if (delivered) {
        sent.provider_reminded_at = now;
        providerEmails += 1;
      }
    }
    if ((!booking.customer_email || booking.customer_reminded_at || sent.customer_reminded_at) &&
        (booking.provider_reminded_at || sent.provider_reminded_at)) sent.reminder_sent_at = now;
    if (Object.keys(sent).length) {
      const { error } = await supabase.from("bookings").update(sent)
        .eq("id", booking.id).eq("status", "confirmed").eq("updated_at", booking.updated_at);
      if (error) throw error;
    }
  }

  return `${bookings.length} appointment(s) tomorrow: ${customerEmails} customer and ${providerEmails} provider reminder(s) sent`;
}


/**
 * Invites providers to answer the follow-up survey on jobs that have closed.
 *
 * Daily, and one invitation per job ever. A provider asked twice about the
 * same job concludes the survey is automated noise and stops answering all of
 * them -- which costs more than the one response it might have gained.
 */
async function providerFollowupSurveys() {
  const supabase = requireSupabase();

  const { data: jobs, error } = await supabase
    .from("jobs")
    .select("id, expert_id, reference, job_name, customer_name, status, source")
    .in("status", ["customer_confirmed", "unverifiable", "cancelled"])
    .limit(BATCH_LIMIT);

  if (error) {
    if (error.code === "42P01" || /schema cache/i.test(error.message || "")) return null;
    throw new Error(`could not read jobs: ${error.message}`);
  }
  if (!jobs || jobs.length === 0) return null;

  const jobIds = jobs.map((job) => job.id);

  const [invitedResult, answeredResult] = await Promise.all([
    supabase.from("provider_survey_invitations").select("job_id").in("job_id", jobIds),
    supabase.from("provider_followup_surveys").select("job_id").in("job_id", jobIds),
  ]);

  // The surveys tables may not be installed on this environment yet.
  if (invitedResult.error && /schema cache|42P01/i.test(invitedResult.error.message || invitedResult.error.code || "")) {
    return null;
  }

  const invited = new Set((invitedResult.data || []).map((row) => row.job_id));
  const answered = new Set((answeredResult.data || []).map((row) => row.job_id));
  const due = jobs.filter((job) => !invited.has(job.id) && !answered.has(job.id));

  if (due.length === 0) return null;

  const expertIds = [...new Set(due.map((job) => job.expert_id))];
  const { data: experts } = await supabase
    .from("experts")
    .select("expert_id, name, business_name, business_email")
    .in("expert_id", expertIds);

  const { data: links } = await supabase
    .from("expert_user_links")
    .select("expert_id, user_id")
    .in("expert_id", expertIds);

  const userIds = (links || []).map((l) => l.user_id).filter(Boolean);
  const { data: users } = userIds.length
    ? await supabase.from("user_profiles").select("user_id, email").in("user_id", userIds)
    : { data: [] };

  const emailByUserId = new Map((users || []).map((u) => [u.user_id, u.email]));
  const userIdByExpert = new Map((links || []).map((l) => [l.expert_id, l.user_id]));
  const expertsById = new Map((experts || []).map((e) => [e.expert_id, e]));

  let sent = 0;

  for (const job of due) {
    const expert = expertsById.get(job.expert_id);
    const to = expert?.business_email || emailByUserId.get(userIdByExpert.get(job.expert_id));

    // Marked as invited either way: with no address this will never be
    // sendable, and leaving it unmarked means re-attempting it every day.
    const { error: markError } = await supabase
      .from("provider_survey_invitations")
      .insert({ expert_id: job.expert_id, job_id: job.id });

    // A duplicate means another instance got there first, which is fine.
    if (markError && markError.code !== "23505") continue;
    if (markError) continue;
    if (!to) continue;

    await sendMail({
      to,
      subject: `How did ${job.reference} go?`,
      text: `Your job "${job.job_name}" for ${job.customer_name} has closed. A few quick questions in your SmartLink dashboard would help us send you better opportunities. We will never ask what you earned.`,
      html: `
        <p>Your job <strong>${job.job_name}</strong> for ${job.customer_name} has closed.</p>
        <p>A few quick questions in your dashboard would help us send you better opportunities —
        whether the request described the work accurately, whether the customer was responsive, and
        whether it was worth your time.</p>
        <p style="color:#6B7280;font-size:13px;">We will never ask what you earned.</p>`,
    });

    sent += 1;
  }

  return sent > 0 ? `${sent} follow-up survey invitation(s) sent` : null;
}

/** Called once at boot. */
function registerAll() {
  register("quotation_expiry_reminders", quotationExpiryReminders);
  register("daily_lead_summary", dailyLeadSummary);
  register("appointment_reminders", appointmentReminders);
  // Lives in its own module: the schedule logic is a pure function there, so
  // it can be tested without a mail service or a database.
  const { runJobMonitoring } = require("./job-monitoring-runner.service");
  register("job_monitoring", runJobMonitoring);
  register("job_customer_mail",require("./job-monitoring-runner.service").retryCustomerMail);
  register("provider_followup_surveys", providerFollowupSurveys);
}

module.exports = {
  registerAll,
  quotationExpiryReminders,
  dailyLeadSummary,
  appointmentReminders,
  providerFollowupSurveys,
};
