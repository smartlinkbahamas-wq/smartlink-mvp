const { requireSupabase } = require("../utils/supabase-guard");
const { sendMail } = require("./mail.service");

async function notifyProvider(expertId, subject, text) {
  if (!expertId) return false;
  try {
    const db = requireSupabase();
    const { data } = await db
      .from("experts")
      .select("business_email")
      .eq("expert_id", expertId)
      .maybeSingle();
    let to = data?.business_email;
    if (!to) {
      const link = await db
        .from("expert_user_links")
        .select("user_id")
        .eq("expert_id", expertId)
        .limit(1)
        .maybeSingle();
      if (link.data)
        to = (await db.from("user_profiles").select("email").eq("user_id", link.data.user_id).maybeSingle())
          .data?.email;
    }
    if (to) return (await sendMail({ to, subject, text })).sent;
  } catch (err) {
    console.warn("Provider notice unavailable", err.message);
  }
  return false;
}

async function notifyLead(expertId, appointment = false) {
  const { data, error } = await requireSupabase()
    .from("notification_preferences")
    .select("lead_alerts")
    .eq("expert_id", expertId)
    .maybeSingle();
  if (error || (data && data.lead_alerts !== "immediate")) return false;
  if (appointment)
    return notifyProvider(
      expertId,
      "New appointment request on SmartLink",
      "Open Calendar on your SmartLink dashboard to confirm or decline the requested time.",
    );
  return notifyProvider(
    expertId,
    "New opportunity on SmartLink",
    "Open Opportunities on your SmartLink dashboard to review the customer request.",
  );
}
module.exports = { notifyProvider, notifyLead };
