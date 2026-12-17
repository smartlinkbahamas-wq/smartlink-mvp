const { test } = require("node:test");
const assert = require("node:assert/strict");

// Keep all database and mail activity in memory, including scheduler runs.
let tables;
let deliver;
let databaseNow;
const guard = require("../src/utils/supabase-guard");
const mail = require("../src/services/mail.service");
guard.requireSupabase = () => ({ from, rpc: async () => ({ data: 2 }) });
mail.sendMail = (message) => deliver(message);
const { decideNotices, runJobMonitoring } = require("../src/services/job-monitoring-runner.service");
const quotes = require("../src/services/quotation.service");

function from(table) {
  const filters = [];
  let insert, update, remove;
  function execute(single) {
    const rows = tables[table];
    assert.ok(rows, 'Unexpected query on ' + table);
    if (insert) rows.push({ id: String(rows.length + 1), ...insert });
    const result = rows.filter(row => filters.every(test => test(row)));
    if (update) result.forEach(row => Object.assign(row, update));
    if (remove) tables[table] = rows.filter(row => !result.includes(row));
    return { data: structuredClone(single ? result.at(-1) ?? null : result) };
  }
  return {
    select() { return this; },
    order() { return this; },
    limit() { return this; },
    eq(key, value) { filters.push(row => row[key] === value); return this; },
    is(key, value) { return this.eq(key, value); },
    in(key, values) { filters.push(row => values.includes(row[key])); return this; },
    gt(key, value) {
      filters.push(row => Date.parse(row[key]) > (value === "now" ? databaseNow : Date.parse(value)));
      return this;
    },
    insert(values) { insert = values; return this; },
    update(values) { update = values; return this; },
    delete() { remove = true; return this; },
    single() { return execute(true); },
    maybeSingle() { return execute(true); },
    then(resolve) { resolve(execute(false)); },
  };
}

const day = 86400000;
const settings = { unverifiable_after_days: 7, send_extra_reminder_before_calls: true };
test("the call prompt is independent of overdue notices and stops after confirmation", () => {
  const job = { status: "provider_completed", settings, alreadySent: ["admin_notified"] };
  assert.deepEqual(decideNotices({ ...job, awaitingCustomerDays: 6 }), ["extra_reminder"]);
  job.alreadySent.push("extra_reminder");
  assert.deepEqual(decideNotices({ ...job, awaitingCustomerDays: 7 }), ["unverifiable_notice"]);
  assert.deepEqual(decideNotices({ ...job, awaitingCustomerDays: 7, hasConfirmation: true }), []);
  assert.deepEqual(decideNotices({ ...job, awaitingCustomerDays: 7, status: "disputed" }), []);
  job.alreadySent.push("unverifiable_notice");
  assert.deepEqual(decideNotices({ ...job, awaitingCustomerDays: 8 }), []);
});

test("day seven retries failed delivery and emails the admin exactly once on success", async () => {
  process.env.JOB_MONITORING_ADMIN_EMAIL = "admin@example.com";
  const messages = [];
  deliver = async message => ({ sent: messages.push(message) > 1 });
  tables = {
    job_monitoring_settings: [settings],
    jobs: [{ id: "job", expert_id: "provider", status: "provider_completed", reference: "JOB-1",
      actual_completion_date: new Date(Date.now() - 7 * day).toISOString().slice(0, 10) }],
    job_monitoring_events: ["admin_notified", "extra_reminder"].map(event_type => ({ job_id: "job", event_type })),
    experts: [], job_completion_confirmations: [],
  };
  assert.equal(await runJobMonitoring(), null);
  assert.equal(tables.job_monitoring_events.length, 2);
  assert.match(await runJobMonitoring(), /1 notice/);
  assert.equal(await runJobMonitoring(), null);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].to, "admin@example.com");
  assert.match(messages[1].subject, /Telephone verification.*JOB-1/);
  assert.equal(tables.job_monitoring_events.at(-1).sent_to, messages[1].to);
});

function fixture(days = -1, status = "sent") {
  databaseNow = Date.now();
  const deadline = new Date(databaseNow + days * day).toISOString();
  const quote = { id: "quote", expert_id: "provider", status, valid_until: deadline,
    updated_at: "2025-01-01T00:00:00Z", total: 100, terms: "Original", job_name: "Service" };
  tables = {
    quotations: [quote], experts: [{ expert_id: "provider" }],
    secure_links: [{ id: "link", expert_id: "provider", subject_id: quote.id, subject_type: "quotation",
      purpose: "quotation_approval", used_at: null, revoked_at: null, expires_at: deadline }],
  };
  return quote;
}

test("expired quotations reject edits and re-sends, while revisions get a new draft", async () => {
  const original = fixture();
  const expired = quotes.decorate(original);
  assert.equal(expired.is_locked, true);
  assert.equal(expired.effective_status, "expired");
  const locked = { statusCode: 409, details: { code: "quotation_locked" } };
  await assert.rejects(quotes.updateQuotation("provider", "quote", { terms: "New" }), locked);
  await assert.rejects(quotes.sendQuotation("provider", "quote"), locked);
  const revision = await quotes.reviseQuotation("provider", "quote");
  assert.equal(revision.is_locked, false);
  assert.equal(revision.reference, "QUO-0002");
  assert.equal(revision.supersedes_id, original.id);
  assert.equal(original.status, "superseded");
  assert.equal(original.terms, "Original");
});

test("a save that crosses the deadline leaves the quote untouched", async () => {
  const original = fixture(1);
  assert.equal(quotes.decorate(original).is_locked, false);
  databaseNow += day;
  await assert.rejects(quotes.updateQuotation("provider", "quote", {
    customerName: "Customer", customerEmail: "customer@example.com", jobName: "Changed",
  }), { statusCode: 409 });
  assert.equal(original.job_name, "Service");
});

test("extending an unchanged quote updates only its outstanding approval link", async () => {
  const original = fixture();
  const [link] = tables.secure_links;
  const old = link.expires_at;
  tables.secure_links.push({ ...link, revoked_at: old }, { ...link, used_at: old });
  const result = await quotes.extendValidity("provider", "quote", 7);
  assert.equal(result.is_expired, false);
  assert.ok(Date.parse(result.valid_until) >= databaseNow + 7 * day);
  assert.equal(original.terms, "Original");
  assert.equal(original.total, 100);
  assert.deepEqual(tables.secure_links.map(row => row.expires_at), [result.valid_until, old, old]);
});

test("a revoked approval link cannot be revived by extending the deadline", async () => {
  const quote = fixture();
  const deadline = quote.valid_until;
  tables.secure_links[0].revoked_at = deadline;
  await assert.rejects(quotes.extendValidity("provider", "quote", 7), { statusCode: 409 });
  assert.equal(quote.valid_until, deadline);
  assert.equal(quotes.decorate(quote).is_locked, true);
});
