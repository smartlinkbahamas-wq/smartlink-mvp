const { requireSupabase } = require("../utils/supabase-guard");
const { AppError } = require("../utils/app-error");

async function acceptedIntroduction(expertId, id, email) {
  if (!id) return null;
  const { data, error } = await requireSupabase()
    .from("introduction_requests")
    .select("id,lead_id,lead_email")
    .eq("expert_id", expertId)
    .eq("id", id)
    .eq("status", "accepted")
    .maybeSingle();
  if (error) throw new AppError("Could not check this introduction.", 503);
  if (!data || !data.lead_id || data.lead_email.trim().toLowerCase() !== email?.trim().toLowerCase()) {
    throw new AppError("Choose an accepted introduction for this customer.", 409);
  }
  return data;
}

async function quoteOrigin(expertId, payload, existing = {}) {
  const id = payload.introductionRequestId ?? existing.introduction_request_id;
  const intro = await acceptedIntroduction(expertId, id, payload.customerEmail);
  if (payload.sourceEstimateId)
    await require("./quickcost.service").getEstimate(expertId, payload.sourceEstimateId);
  return {
    ...payload,
    introductionRequestId: intro?.id,
    leadId: intro?.lead_id ?? existing.lead_id,
    sourceEstimateId: payload.sourceEstimateId ?? existing.source_estimate_id,
  };
}
module.exports = { acceptedIntroduction, quoteOrigin };
