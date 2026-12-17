const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { env } = require("../src/config/env");
env.APP_ENCRYPTION_SECRET = "fixture-only";
const day = 86400000;
const ago = (days) => new Date(Date.now() - days * day).toISOString();
let tables, messages, deliver;
// No remote database, mail or model requests. Exercise the service queries against local fixtures.
function from(name) {
  const rows = tables[name];
  assert.ok(rows, "Unexpected query: " + name);
  const filters = [];
  let insert,
    changes,
    limit = Infinity;
  function execute(single = false) {
    if (insert)
      rows.push({ id: String(rows.length + 1), consumed_at: null, attempts: 0, used_at: null, ...insert });
    const result = rows.filter((row) => filters.every((f) => f(row))).slice(0, limit);
    if (changes) result.forEach((row) => Object.assign(row, changes));
    return { data: structuredClone(single ? (result[0] ?? null) : result) };
  }
  return {
    select() {
      return this;
    },
    order() {
      return this;
    },
    limit(n) {
      limit = n;
      return this;
    },
    eq(k, v) {
      filters.push((row) => row[k] === v);
      return this;
    },
    is(k, v) {
      return this.eq(k, v);
    },
    not(k, op, v) {
      assert.equal(op, "is");
      filters.push((row) => row[k] !== v);
      return this;
    },
    in(k, values) {
      filters.push((row) => values.includes(row[k]));
      return this;
    },
    gte(k, v) {
      filters.push((row) => row[k] >= v);
      return this;
    },
    gt(k, v) {
      filters.push((row) => row[k] > v);
      return this;
    },
    lt(k, v) {
      filters.push((row) => row[k] < v);
      return this;
    },
    lte(k, v) {
      filters.push((row) => row[k] <= v);
      return this;
    },
    insert(row) {
      insert = row;
      return this;
    },
    update(row) {
      changes = row;
      return this;
    },
    single() {
      return execute(true);
    },
    maybeSingle() {
      return execute(true);
    },
    then(resolve) {
      resolve(execute());
    },
  };
}
require("../src/utils/supabase-guard").requireSupabase = () => ({ from });
const mail = require("../src/services/mail.service");
mail.sendMail = async (message) => {
  messages.push(message);
  return { sent: deliver };
};
mail.isMailConfigured = () => true;
const trust = require("../src/services/lead-trust.service");
const { notifyLead, notifyProvider } = require("../src/services/notice.service");
const { dailyLeadSummary, appointmentReminders } = require("../src/services/scheduler-tasks.service");
const { templateSchema } = require("../src/controllers/quotation-library.controller");
const { quotationBaseSchema, extendValiditySchema } = require("../src/validators/business.validator");
const { buildTotals, requireVatRegistration } = require("../src/services/quotation.service");
const { updateInvoice } = require("../src/services/invoice.service");
const { publicSlots, currentLocalTime } = require("../src/services/appointment-request.service");
const { getAvailability, updateBookingStatus } = require("../src/services/calendar.service");
const monitoring = require("../src/services/job-monitoring.service");
const { runJobMonitoring, sendUnverifiable } = require("../src/services/job-monitoring-runner.service");
const { localSuggestion } = require("../src/services/ai-intake.service");
const { createSecureLink } = require("../src/services/secure-link.service");
const { submitConfirmation, submitSurveyOnly } = require("../src/controllers/job-monitoring.controller");
const email = "alex@example.test";
const lines = [
  { label: "Labour", quantity: 2, unitPrice: 50 },
  { label: "Colour", informational: true, value: "Pink", unitPrice: 999 },
];
beforeEach(() => {
  messages = [];
  deliver = true;
  tables = {
    experts: [{ expert_id: "e", business_email: "provider@example.test" }],
    expert_user_links: [],
    notification_preferences: [],
    introduction_requests: [],
    customer_email_verifications: [],
    customer_restrictions: [],
    secure_links: [],
    secure_link_access: [],
    job_completion_confirmations: [],
    customer_satisfaction_surveys: [],
    job_monitoring_settings: [],
    job_verification_attempts: [],
    jobs: [],
    job_monitoring_events: [],
    bookings: [],
    availability_blocks: [],
    provider_working_hours: [],
    invoices: [],
    invoice_payments: [],
  };
});
test("email proof is bound to one address, expires, and respects restrictions", async () => {
  const { code } = await trust.startEmailVerification(email);
  const { verificationProof: proof } = await trust.confirmEmailVerification(email, code);
  assert.equal(await trust.requireVerifiedCustomer("  ALEX@example.test ", proof), email);
  assert.notEqual(tables.customer_email_verifications[0].proof_hash, proof);
  await assert.rejects(trust.requireVerifiedCustomer("other@example.test", proof), /Verify/);
  await assert.rejects(trust.requireVerifiedCustomer(email, "wrong"), /Verify/);
  tables.customer_restrictions.push({ email });
  await assert.rejects(trust.requireVerifiedCustomer(email, proof), /on hold/);
  tables.customer_restrictions = [];
  tables.customer_email_verifications[0].consumed_at = ago(0.1);
  await assert.rejects(trust.requireVerifiedCustomer(email, proof), /Verify/);
});
test("only suspicious declines leave the acceptance denominator", () => {
  const rows = ["declined", "accepted", "declined"].map((status, id) => ({ status, id }));
  assert.deepEqual(trust.eligibleOpportunities(rows, [0, 1]), rows.slice(1));
});
test("daily and off suppress immediate leads while operational notices still send", async () => {
  const pref = { expert_id: "e", lead_alerts: "immediate" };
  tables.notification_preferences.push(pref);
  assert.equal(await notifyLead("e"), true);
  for (const mode of ["daily_summary", "off"]) {
    pref.lead_alerts = mode;
    assert.equal(await notifyLead("e"), false);
    assert.equal(await notifyProvider("e", "Dispute", "Review this job"), true);
  }
  assert.equal(messages.length, 3);
});
test("late daily summary includes leads since the previous run and retries failed mail", async () => {
  const before = ago(1.1);
  const pref = { expert_id: "e", lead_alerts: "daily_summary", daily_summary_last_sent_at: before };
  tables.notification_preferences.push(pref);
  tables.introduction_requests = [ago(2), ago(1.05), ago(0.1)].map((created_at, id) => ({
    id,
    expert_id: "e",
    created_at,
  }));
  deliver = false;
  await dailyLeadSummary();
  assert.equal(pref.daily_summary_last_sent_at, before);
  deliver = true;
  await dailyLeadSummary();
  await dailyLeadSummary();
  assert.match(messages[1].subject, /2 new opportunities/);
  assert.equal(messages.length, 2);
});
test("templates retain lines and fractional validity but strip customer and attribution fields", () => {
  const base = { jobName: "Package", lineItems: lines, validityDays: 0.5 };
  const payload = {
    ...base,
    customerName: "Alex",
    customerEmail: email,
    customerPhone: "123",
    sourceEstimateId: "private",
    leadId: "lead",
    introductionRequestId: "intro",
  };
  assert.deepEqual(templateSchema.parse(payload), base);
  assert.equal(
    quotationBaseSchema.safeParse({ ...base, customerName: "Alex", customerEmail: email }).success,
    true,
  );
  assert.equal(extendValiditySchema.safeParse({ additionalDays: 0.25 }).success, true);
  assert.equal(extendValiditySchema.safeParse({ additionalDays: 0 }).success, false);
});
test("document totals round lines, ignore notes and apply discount before tax and shipping", () => {
  const result = buildTotals({
    lineItems: lines,
    discountPercent: 10,
    taxRatePercent: 10,
    additionalCosts: 6,
  });
  assert.deepEqual(
    [result.subtotal, result.discountTotal, result.taxableAmount, result.taxAmount, result.total],
    [100, 10, 90, 9, 105],
  );
  assert.equal(result.lineItems[1].value, "Pink");
  assert.equal(result.lineItems[1].unitPrice, null);
  assert.equal(
    buildTotals({
      lineItems: [
        { label: "a", quantity: 1.5, unitPrice: 1.01 },
        { label: "b", quantity: 1.5, unitPrice: 1.01 },
      ],
    }).total,
    3.04,
  );
  assert.equal(buildTotals({ lineItems: lines }).taxRatePercent, 0);
  assert.throws(() => requireVatRegistration({ vat_registered: true, vat_number: "  " }, 10), /registration/);
});
test("editing a draft invoice retains notes and terms, validates VAT and locks after sending", async () => {
  const draft = {
    id: "i",
    status: "draft",
    expert_id: "e",
    line_items: lines,
    terms: "Retain",
    deposit_amount: 0,
    discount_percent: 10,
    additional_costs: 6,
    total: 96,
  };
  tables.invoices.push(draft);
  await assert.rejects(updateInvoice("e", "i", { taxRatePercent: 10 }), /registration/);
  Object.assign(tables.experts[0], { vat_registered: true, vat_number: "TEST" });
  const saved = await updateInvoice("e", "i", { taxRatePercent: 10 });
  assert.equal(saved.total, 105);
  assert.equal(saved.terms, "Retain");
  assert.equal(saved.line_items[1].value, "Pink");
  draft.status = "sent";
  await assert.rejects(updateInvoice("e", "i", { additionalCosts: 12 }), /draft/);
});
test("available times exclude blocked, occupied and past slots and disclose only free times", async () => {
  const date = "2099-01-05";
  tables.provider_working_hours.push({
    expert_id: "e",
    weekday: new Date(date + "T12:00:00").getDay(),
    opens_at: "09:00",
    closes_at: "12:00",
    is_open: true,
  });
  tables.bookings.push({
    expert_id: "e",
    customer_name: "Private",
    scheduled_on: date,
    starts_at: "09:30",
    duration_minutes: 60,
    status: "pending",
  });
  tables.availability_blocks.push({
    expert_id: "e",
    starts_on: date,
    ends_on: date,
    starts_at: "11:00",
    ends_at: "11:30",
    reason: "Private",
  });
  const { slots } = await getAvailability("e", date);
  assert.deepEqual(publicSlots(date, slots, date + " 09:00"), [
    { startsAt: "10:30", endsAt: "11:00" },
    { startsAt: "11:30", endsAt: "12:00" },
  ]);
  assert.equal(currentLocalTime(new Date("2026-12-15T01:00:00Z")), "2026-12-14 20:00");
});
test("accepting a pending appointment sends one decision and cannot be repeated", async () => {
  tables.bookings.push({
    id: "b",
    expert_id: "e",
    customer_email: email,
    status: "pending",
    source: "smartlink",
    scheduled_on: "2099-01-05",
    starts_at: "09:00",
  });
  await updateBookingStatus("e", "b", "confirmed");
  await updateBookingStatus("e", "b", "confirmed");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, email);
});
test("follow-up starts when reported and works beyond the first 100 jobs", async () => {
  assert.equal(
    monitoring.daysAwaitingCustomer({
      actual_completion_date: "2020-01-01",
      completion_requested_at: ago(0.5),
    }),
    0,
  );
  process.env.JOB_MONITORING_ADMIN_EMAIL = "admin@example.test";
  tables.jobs = Array.from({ length: 101 }, (_, i) => ({
    id: String(100 + i),
    expert_id: "e",
    status: "provider_completed",
    completion_requested_at: ago(i === 100 ? 7.1 : 1),
  }));
  await runJobMonitoring();
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /Telephone verification/);
});
test("wrong completion code records no outcome and leaves link available", async () => {
  const link = await createSecureLink({
    subjectId: "job",
    subjectType: "job",
    purpose: "completion_confirmation",
    requireCode: true,
  });
  const req = {
    get: () => null,
    body: {
      token: link.token,
      code: link.code === "123456" ? "654321" : "123456",
      outcome: "completed_satisfactorily",
    },
  };
  await assert.rejects(submitConfirmation(req, {}), /not correct/);
  assert.equal(tables.job_completion_confirmations.length, 0);
  assert.equal(tables.secure_links[0].used_at, null);
  assert.equal(tables.secure_links[0].code_attempts, 1);
});
test("survey-only links accept ratings once and cannot settle a job", async () => {
  tables.jobs.push({ id: "job", expert_id: "e", status: "provider_completed" });
  const link = await createSecureLink({ subjectId: "job", subjectType: "job", purpose: "survey" });
  const req = {
    get: () => null,
    body: { token: link.token, overallRating: 5, outcome: "completed_satisfactorily", code: "123456" },
  };
  await assert.rejects(submitConfirmation(req, {}), /valid/);
  await submitSurveyOnly(req, { json: () => {} });
  await assert.rejects(submitSurveyOnly(req, {}), /already/);
  assert.equal(tables.jobs[0].status, "provider_completed");
  assert.equal(tables.job_completion_confirmations.length, 0);
  assert.equal(tables.customer_satisfaction_surveys[0].overall_rating, 5);
});
test("two unsuccessful calls are required and failed unverifiable mail stays pending", async () => {
  const job = {
    id: "job",
    customer_email: email,
    status: "provider_completed",
    unverifiable_email_pending: true,
  };
  tables.jobs.push(job);
  tables.job_verification_attempts.push({ job_id: "job", outcome: "no_answer" });
  await assert.rejects(monitoring.markUnverifiable("job"), /2 telephone/);
  assert.equal(await sendUnverifiable(job), false);
  assert.equal(messages.length, 0);
  job.status = "unverifiable";
  deliver = false;
  await sendUnverifiable(job);
  assert.equal(job.unverifiable_email_pending, true);
  deliver = true;
  await sendUnverifiable(job);
  await sendUnverifiable(job);
  assert.equal(job.unverifiable_email_pending, false);
  assert.equal(messages.length, 2);
});
test("appointment reminders retry only missing recipients and skip pending bookings", async () => {
  const today = currentLocalTime().slice(0, 10);
  const tomorrow = new Date(Date.parse(today + "T12:00:00Z") + day).toISOString().slice(0, 10);
  const booking = { id: "b", expert_id: "e", customer_email: email, status: "confirmed", scheduled_on: tomorrow,
    starts_at: "10:00", reminder_sent_at: null, customer_reminded_at: ago(0.1), updated_at: ago(1) };
  tables.bookings.push(booking, {...booking, id: "p", status: "pending"});
  deliver = false;
  await appointmentReminders();
  assert.equal(booking.reminder_sent_at, null);
  deliver = true;
  await appointmentReminders();
  await appointmentReminders();
  assert.ok(booking.reminder_sent_at);
  assert.deepEqual(messages.map(m => m.to), ["provider@example.test", "provider@example.test"]);
});

test("local suggestions use the supplied categories and defer ambiguous requests", () => {
  const catalog = {
    categories: [{ id: "el", label: "Electrician (Personal)" }],
    audiences: [{ id: "p", label: "Personal" }],
  };
  assert.equal(localSuggestion("Flickering lights", catalog).suggestion.category, "el");
  assert.equal(localSuggestion("Haircut and wiring", catalog).ok, false);
  assert.equal(localSuggestion("Something else", catalog).ok, false);
});
