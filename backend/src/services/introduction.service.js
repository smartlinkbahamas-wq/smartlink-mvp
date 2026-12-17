const { AppError } = require("../utils/app-error");
const { createRawToken, hashReviewToken } = require("../utils/review-token");
const { requireSupabase } = require("../utils/supabase-guard");
const { findLeadByAssessmentId } = require("./lead.service");
const { trackMetricEvent } = require("./metrics.service");

async function createIntroductionRequests(payload) {
  const supabase = requireSupabase();
  const verifiedEmail = await require("./lead-trust.service").requireVerifiedCustomer(
    payload.leadEmail,
    payload.verificationProof,
  );
  let leadId = payload.leadId;
  if (!leadId && payload.assessmentId) {
    const lead = await findLeadByAssessmentId(payload.assessmentId);
    leadId = lead?.id;
  }
  if (!leadId) {
    throw new AppError("leadId or resolvable assessmentId is required to create introduction requests.", 400);
  }
  const { data: leadRow } = await supabase.from("lead_submissions").select("id, work_email, full_name, phone_number, assessment_id, lead_tier").eq("id", leadId).maybeSingle();
  if (!leadRow || String(leadRow.work_email).toLowerCase() !== verifiedEmail) {
    throw new AppError("The verified email does not match this request.", 403);
  }

  const requestedExpertIds = Array.from(
    new Set((payload.requests || []).map((request) => request.expertId).filter(Boolean)),
  );
  if (requestedExpertIds.length === 0) {
    throw new AppError("At least one expertId is required to create introduction requests.", 400);
  }

  const { data: existingExperts, error: expertsError } = await supabase
    .from("experts")
    .select("expert_id, name, tier")
    .in("expert_id", requestedExpertIds);
  if (expertsError) {
    throw new AppError("Failed to validate experts for introduction requests.", 500, expertsError.message);
  }
  const existingExpertIds = new Map((existingExperts || []).map(item => [item.expert_id, item]));
  const missingExpertIds = requestedExpertIds.filter((id) => !existingExpertIds.has(id));
  if (missingExpertIds.length > 0) {
    throw new AppError(
      `Unknown expertId(s): ${missingExpertIds.join(", ")}. Seed experts table before requesting introductions.`,
      400,
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + 1000 * 60 * 60 * 24 * 14).toISOString();

  if (requestedExpertIds.length !== payload.requests.length) throw new AppError("Select each provider once.", 400);
  const prior = await supabase.from("introduction_requests").select("expert_id").eq("lead_id", leadId).in("expert_id", requestedExpertIds);
  if (prior.error) throw new AppError("Could not check existing introductions.", 503);
  const sent = new Set(prior.data.map(r => r.expert_id));
  const rows = payload.requests.filter(r => !sent.has(r.expertId)).map((request) => ({
    lead_id: leadId,
    assessment_id: leadRow.assessment_id,
    request_key: leadId + ":" + request.expertId,
    expert_id: request.expertId,
    expert_name: existingExpertIds.get(request.expertId).name,
    lead_name: leadRow.full_name,
    lead_email: verifiedEmail,
    lead_phone: leadRow.phone_number || null,
    service_ids: request.serviceIds || [],
    service_names: request.serviceNames || [],
    category: request.category || null,
    urgency_level: request.urgencyLevel || null,
    budget_preference: request.budgetPreference || null,
    billable: leadRow.lead_tier === "premium",
    lead_tier: leadRow.lead_tier,
    expert_tier: ({ featured: "featured", verified: "premium" })[existingExpertIds.get(request.expertId).tier] || "basic",
    status: "submitted",
    created_at: nowIso,
  }));

  if (!rows.length) return { leadId, requests: [], reviewTokens: [] };
  const { data, error } = await supabase
    .from("introduction_requests")
    .upsert(rows, { onConflict: "request_key", ignoreDuplicates: true })
    .select("*");

  if (error) {
    throw new AppError("Failed to create introduction requests.", 500, error.message);
  }

  // Open each inquiry's stage history at 'submitted' so the conversion
  // funnel has a complete denominator. Append-only and non-blocking.
  const { recordStageEvent, SUBJECT_TYPES, ACTOR_TYPES } = require("./pipeline.service");
  for (const row of data || []) {
    await recordStageEvent({
      subjectType: SUBJECT_TYPES.INTRODUCTION_REQUEST,
      subjectId: row.id,
      expertId: row.expert_id,
      leadId: row.lead_id,
      fromStage: null,
      toStage: "submitted",
      actorType: ACTOR_TYPES.CUSTOMER,
    });
  }

  await Promise.all((data || []).map(row => require("./notice.service").notifyLead(row.expert_id)));
  const tokenOutputs = [];
  for (const row of data || []) {
    const rawToken = createRawToken();
    const tokenHash = hashReviewToken(rawToken);
    const { error: tokenError } = await supabase
      .from("review_tokens")
      .insert({
        lead_id: leadId,
        expert_id: row.expert_id,
        introduction_request_id: row.id,
        token_hash: tokenHash,
        expires_at: expiresAt,
      });
    if (tokenError) {
      throw new AppError("Failed to create review token.", 500, tokenError.message);
    }
    tokenOutputs.push({
      expertId: row.expert_id,
      reviewToken: rawToken,
      expiresAt,
    });
  }

  await trackMetricEvent("request_intro_click_rate", {
    lead_id: leadId,
    request_count: (data || []).length,
  });
  await trackMetricEvent("featured_expert_conversion_rate", {
    lead_id: leadId,
    featured_request_count: (data || []).filter((row) => row.expert_tier === "featured").length,
    total_request_count: (data || []).length,
  });

  return {
    leadId,
    requests: data || [],
    reviewTokens: tokenOutputs,
  };
}

module.exports = {
  createIntroductionRequests,
};
