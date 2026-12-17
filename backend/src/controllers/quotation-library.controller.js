const { z } = require("zod");
const { quotationBaseSchema, quotationLineSchema } = require("../validators/business.validator");
const { resolveExpertIdForUser } = require("../utils/expert-identity");
const { requireSupabase } = require("../utils/supabase-guard");
const { AppError } = require("../utils/app-error");

// The reusable part excludes contacts, lead links and private cost references.
const templateSchema = quotationBaseSchema.omit({
  customerName: true,
  customerEmail: true,
  customerPhone: true,
  sourceEstimateId: true,
  leadId: true,
  introductionRequestId: true,
});
const entry = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("template"),
    name: z.string().trim().min(1).max(160),
    template: templateSchema,
  }),
  z.object({ kind: z.literal("item"), line: quotationLineSchema.refine((line) => !line.informational) }),
]);
async function library(req, res) {
  const id = await resolveExpertIdForUser(req.user?.userId);
  const db = requireSupabase();
  const [items, templates, suggestions, profile] = await Promise.all([
    db
      .from("saved_line_items")
      .select("id,label,description,unit_price,unit")
      .eq("expert_id", id)
      .order("label"),
    db.from("quotation_templates").select("id,name,template").eq("expert_id", id).order("name"),
    db
      .from("suggested_charges")
      .select("category,label,charge_type")
      .eq("is_active", true)
      .order("sort_order"),
    db.from("experts").select("category_tags,vat_registered,vat_number").eq("expert_id", id).single(),
  ]);
  if ([items, templates, suggestions, profile].some((r) => r.error))
    throw new AppError("Could not load your quotation library.", 503);
  res.json({
    data: {
      items: items.data,
      templates: templates.data,
      suggestions: suggestions.data,
      categories: profile.data.category_tags,
      vatEligible: Boolean(profile.data.vat_registered && profile.data.vat_number?.trim()),
    },
  });
}
async function change(req, res) {
  const expertId = await resolveExpertIdForUser(req.user?.userId);
  const db = requireSupabase();
  const id = req.params.id;
  const kind = req.params.kind || req.body?.kind;
  if (!["template", "item"].includes(kind) || (id && !z.string().uuid().safeParse(id).success))
    throw new AppError("Invalid library entry.", 400);
  const table = db.from(kind === "template" ? "quotation_templates" : "saved_line_items");
  let query;
  if (req.method === "DELETE") query = table.delete();
  else {
    const result = entry.safeParse(req.body);
    if (!result.success) throw new AppError(result.error.issues[0].message, 400);
    const { name, template, line } = result.data;
    const fields = {
      expert_id: expertId,
      updated_at: new Date().toISOString(),
      ...(template
        ? { name, template }
        : {
            label: line.label,
            description: line.description,
            unit_price: line.unitPrice,
            unit: line.unit,
          }),
    };
    query = id ? table.update(fields) : table.insert(fields);
  }
  if (id) query = query.eq("expert_id", expertId).eq("id", id);
  const { data, error } = await query.select("id").maybeSingle();
  if (error)
    throw new AppError(
      error.code === "23505" ? "Choose a different template name." : "Could not save this change.",
      409,
    );
  if (!data) throw new AppError("Entry unavailable.", 404);
  res.json({ data });
}
module.exports = { library, change, templateSchema };
