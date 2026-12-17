const { AppError } = require("../utils/app-error");
const { requireSupabase } = require("../utils/supabase-guard");
const { requireVerifiedCustomer } = require("./lead-trust.service");
const { getAvailability } = require("./calendar.service");
const { listPublicServiceMenu } = require("./service-menu.service");
const { findLeadByAssessmentId } = require("./lead.service");
const { notifyLead } = require("./notice.service");
const { trackMetricEvent } = require("./metrics.service");

function currentLocalTime(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Nassau",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return fmt.format(now);
}
function publicSlots(date, slots, now = currentLocalTime()) {
  return slots
    .filter((slot) => slot.available && date + " " + slot.startsAt > now)
    .map(({ startsAt, endsAt }) => ({ startsAt, endsAt }));
}
async function availableService({ expertId, serviceId, date }) {
  const service = (await listPublicServiceMenu(expertId)).find(
    (item) => item.id === serviceId && item.bookable,
  );
  if (!service) throw new AppError("Choose a service available for booking.", 404);
  const { slots } = await getAvailability(expertId, date, {
    durationMinutes: service.duration_minutes || 60,
  });
  return { service, slots: publicSlots(date, slots) };
}
async function requestAppointment(input) {
  const { expertId, serviceId, date, startsAt, assessmentId, verificationProof } = input;
  const email = await requireVerifiedCustomer(input.email, verificationProof);
  const lead = await findLeadByAssessmentId(assessmentId);
  if (!lead || lead.work_email.trim().toLowerCase() !== email)
    throw new AppError("Verify this request again.", 403);
  const { service, slots } = await availableService(input);
  if (!slots.some((slot) => slot.startsAt === startsAt))
    throw new AppError("Choose another available time.", 409);
  const { data, error } = await requireSupabase().rpc("request_service_appointment", {
    p_expert: expertId,
    p_service: serviceId,
    p_lead: lead.id,
    p_email: email,
    p_date: date,
    p_time: startsAt,
    p_duration: service.duration_minutes || 60,
  });
  if (error) {
    if (error.code === "23505")
      throw new AppError("An appointment already exists or the introduction is closed.", 409);
    if (error.code === "42501")
      throw new AppError("Please contact SmartLink support about this request.", 403);
    if (["P0002", "23P01"].includes(error.code))
      throw new AppError("This appointment is no longer available. Choose another time.", 409);
    throw new AppError("Could not request an appointment. Please try again.", 503);
  }
  if (data.created) {
    await trackMetricEvent("request_intro_click_rate", { lead_id: lead.id, request_count: 1 });
    await trackMetricEvent("featured_expert_conversion_rate", {
      lead_id: lead.id,
      featured_request_count: data.tier === "featured" ? 1 : 0,
      total_request_count: 1,
    });
  }
  await notifyLead(expertId, true);
  return { status: "pending" };
}
module.exports = { availableService, requestAppointment, publicSlots, currentLocalTime };
