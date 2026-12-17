import { clearAdminSession } from "@/lib/admin-session";
import type {
  AssessmentSubmission,
  BackendMatchRecommendation,
  ExpertApplicationStatusView,
  MissingFeedbackReason,
  ResultsFeedbackAnswer,
  ServiceCategory,
  ServiceMenuItem,
  ServiceMenuItemInput,
} from "@/types";

const DEFAULT_API_BASE = "http://localhost:5000/api";

function getApiBaseUrl() {
  return process.env.NEXT_PUBLIC_API_BASE_URL || DEFAULT_API_BASE;
}

async function postJson<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try { message = JSON.parse(text).message || text; } catch { /* Non-JSON response */ }
    throw new Error(message || "Request failed. Try again.");
  }

  return response.json() as Promise<T>;
}

async function postJsonWithAuth<T>(path: string, payload: unknown, token: string): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const text = await response.text();
    if (response.status === 401 && typeof window !== "undefined") {
      clearAdminSession();
      if (!window.location.pathname.startsWith("/login") && !window.location.pathname.startsWith("/quiz")) {
        window.location.href = "/login?expired=true";
      }
    }
    let errorMsg = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed.message) errorMsg = parsed.message;
    } catch { /* Use the response text for non-JSON errors. */ }
    throw new Error(errorMsg || `Backend API failed: ${response.status}`);
  }

  return response.json() as Promise<T>;
}

async function requestWithAuth<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(init?.headers || {}),
    },
  });

  if (!response.ok) {
    const text = await response.text();
    if (response.status === 401 && typeof window !== "undefined") {
      clearAdminSession();
      if (!window.location.pathname.startsWith("/login") && !window.location.pathname.startsWith("/quiz")) {
        window.location.href = "/login?expired=true";
      }
    }
    let errorMsg = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed.message) errorMsg = parsed.message;
    } catch { /* Use the response text for non-JSON errors. */ }
    throw new Error(errorMsg || `Backend API failed: ${response.status}`);
  }

  return response.json() as Promise<T>;
}

function derivePreferredSupportType(submission: AssessmentSubmission) {
  const joined = submission.responses
    .map((response) => `${response.selectedOptionText} ${response.selectedOptionLabel}`)
    .join(" ")
    .toLowerCase();

  if (
    joined.includes("do it for me") ||
    joined.includes("done-for-you") ||
    joined.includes("someone to handle it") ||
    joined.includes("full setup done for me")
  ) {
    return "Do it for me";
  }

  if (joined.includes("advice")) return "Advice";
  return "Guided";
}

export async function createLeadInBackend(submission: AssessmentSubmission) {
  const preferredSupportType = derivePreferredSupportType(submission);
  const smartIntent = submission.diagnosticProfile?.smartIntentTag
    ? submission.diagnosticProfile.smartIntentTag
    : preferredSupportType === "Do it for me"
      ? "do_it_for_me"
      : preferredSupportType === "Advice"
        ? "advice"
        : "guided";
  return postJson<{ success: boolean; data: { id: string; assessment_id?: string } }>("/leads", {
    verificationProof: customerProof(submission.lead.workEmail),
    fullName: submission.lead.fullName,
    workEmail: submission.lead.workEmail,
    phoneNumber: submission.lead.phoneNumber,
    audienceSegment: submission.lead.audienceSegment,
    companyName: submission.lead.companyName,
    role: submission.lead.role,
    businessType: submission.lead.businessType,
    location: submission.lead.location,
    locationScope: submission.lead.locationScope,
    island: submission.lead.island,
    website: submission.lead.website,
    teamSize: submission.lead.teamSize,
    budgetPreference: submission.lead.budgetPreference,
    urgencyPreference: submission.lead.urgencyPreference,
    priorConsultingExperience: submission.lead.priorConsultingExperience,
    leadTier: submission.leadTier,
    assessmentId: submission.assessmentId,
    normalizedScore: submission.normalizedScore,
    highestRiskCategory: submission.highestRiskCategory,
    selectedCategory: submission.highestRiskCategory,
    primaryIssue: submission.highestRiskCategory,
    preferredSupportType,
    metadata: {
      priorityActions: submission.priorityActions,
      diagnosticProfile: submission.diagnosticProfile,
      intent: smartIntent,
      supportPreference: preferredSupportType,
      diagnosticGoal: submission.diagnosticProfile?.goalOptionText,
      smartSignals: {
        urgentProblemSignal: Boolean(submission.diagnosticProfile?.urgentProblemSignal),
        premiumDoItForMeSignal: Boolean(submission.diagnosticProfile?.premiumDoItForMeSignal),
        needsGuidedExperienceSignal: Boolean(submission.diagnosticProfile?.needsGuidedExperienceSignal),
      },
      responses: submission.responses,
      customerDescription: submission.customerDescription || null,
    },
    source: "web",
  });
}

export async function recommendMatchesFromBackend(submission: AssessmentSubmission) {
  const response = await postJson<{
    success: boolean;
    data: { recommendations: BackendMatchRecommendation[]; count: number };
  }>("/matches/recommend", {
    assessmentId: submission.assessmentId,
    selectedCategory: submission.highestRiskCategory,
    highestRiskCategory: submission.highestRiskCategory,
    primaryIssue: submission.highestRiskCategory,
    preferredSupportType: derivePreferredSupportType(submission),
    location: submission.lead.location,
    urgencyPreference: submission.lead.urgencyPreference,
    budgetPreference: submission.lead.budgetPreference,
  });

  return response.data.recommendations;
}

export async function submitPrivateFeedbackToBackend(params: {
  submission: AssessmentSubmission;
  matchHelpfulRating: ResultsFeedbackAnswer;
  feedbackReason: MissingFeedbackReason[];
  expertId?: string;
}) {
  const { submission, matchHelpfulRating, feedbackReason, expertId } = params;
  return postJson("/feedback/private", {
    assessmentId: submission.assessmentId,
    expertId,
    matchHelpfulRating,
    feedbackReason,
  });
}

export async function submitPublicReviewToBackend(payload: {
  token: string;
  publicStarRating: number;
  publicReviewComment?: string;
  wouldRecommend?: boolean;
  matchHelpfulRating?: ResultsFeedbackAnswer;
  feedbackReason?: MissingFeedbackReason[];
}) {
  return postJson("/reviews/public", payload);
}

export async function createIntroductionRequestsInBackend(params: {
  assessmentId?: string;
  submission?: AssessmentSubmission;
  leadName?: string;
  leadEmail?: string;
  leadPhone?: string;
  requests: Array<{
    expertId: string;
    expertName: string;
    serviceIds?: string[];
    serviceNames?: string[];
    category?: string;
    urgencyLevel?: string;
    budgetPreference?: string;
    billable?: boolean;
    leadTier?: string;
    expertTier?: string;
  }>;
}) {
  const assessmentId = params.assessmentId || params.submission?.assessmentId;
  const leadName = params.leadName || params.submission?.lead.fullName || "Client";
  const leadEmail = params.leadEmail || params.submission?.lead.workEmail || "client@example.com";
  const leadPhone = params.leadPhone || params.submission?.lead.phoneNumber;

  return postJson<{
    success: boolean;
    data: { reviewTokens: Array<{ expertId: string; reviewToken: string; expiresAt: string }> };
  }>("/introduction-requests", {
    verificationProof: customerProof(leadEmail),
    assessmentId,
    leadName,
    leadEmail,
    leadPhone,
    requests: params.requests,
  });
}

export async function uploadExpertDocumentToBackend(file: File, token: string) {
  const formData = new FormData();
  formData.append("document", file);

  const response = await fetch(`${getApiBaseUrl()}/experts/documents/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: formData,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || `Backend API failed: ${response.status}`);
  }

  return response.json() as Promise<{ success: boolean; data: { fileUrl: string; fileName: string } }>;
}

export async function submitExpertApplicationToBackend(
  payload: {
    fullName: string;
    professionalTitle: string;
    businessName: string;
    workEmail: string;
    phoneNumber: string;
    primaryLocation: string;
    mainSpecialization: string;
    hourlyRate: string;
    shortBio: string;
    availabilityStatus: string;
    maxClientsPerWeek: string;
    preferredWorkTypes: string;
    governmentIdUploaded: boolean | string;
    professionalHeadshotUploaded: boolean | string;
    // Certifications and references accept several documents, so they may
    // arrive as a list of paths.
    referenceContactsReady: boolean | string | string[];
    businessLicenseAttached: boolean | string;
    certificationsProvided: boolean | string | string[];
  },
  token: string,
) {
  return postJsonWithAuth<{ success: boolean; data: { application_id: string; status: string } }>(
    "/experts/applications/submit",
    payload,
    token,
  );
}

export async function getMyExpertApplicationStatus(token: string) {
  const response = await requestWithAuth<{ success: boolean; data: ExpertApplicationStatusView | null }>(
    "/experts/applications/me",
    token,
  );
  return response.data;
}

export interface DashboardOpportunity {
  id: string; clientName: string; category: string; status: string; postedAt: string;
  description: string; urgency: string; location: string; budgetRange: string;
  appointment?: { service_name: string; scheduled_on: string; starts_at: string };
}
interface ExpertDashboard {
  opportunities: DashboardOpportunity[];
  profile: Record<string, unknown> & {
    name: string; role: string; organization: string; location: string; hourly_rate_usd: string;
    availability_status?: string; remote_available?: boolean;
    metadata?: { introduction_bio?: { text?: string; status?: string }; custom_packages?: unknown[] };
  };
  reviews: Record<string, unknown>[];
  metrics: Record<string, number | string>;
  analytics: { impressionsByDate: { date: string; views: number }[] };
}
export async function getExpertDashboardData(token: string) {
  const response = await requestWithAuth<{ success: boolean; data: ExpertDashboard }>(
    "/experts/dashboard",
    token,
  );
  return response.data;
}

export async function getClientDashboardData(token: string) {
  const response = await requestWithAuth<{ success: boolean; data: Record<string, unknown> }>(
    "/client/dashboard",
    token,
  );
  return response.data;
}

export async function submitClientReviewToBackend(
  payload: {
    leadId: string;
    expertId: string;
    publicStarRating: number;
    publicReviewComment?: string;
    wouldRecommend?: boolean;
    matchHelpfulRating?: string;
    feedbackReason?: string[];
  },
  token: string,
) {
  return postJsonWithAuth<{ success: boolean; data: Record<string, unknown> }>(
    "/client/reviews",
    payload,
    token,
  );
}

// PATCH, not POST: the backend registers only expertsRouter.patch("/me"),
// so the previous POST never reached it and profile saves silently failed.
export async function updateExpertProfile(payload: Record<string, unknown>, token: string) {
  return requestWithAuth<{ success: boolean; data: Record<string, unknown> }>("/experts/me", token, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function updateOpportunityStatus(
  opportunityId: string,
  status: "accepted" | "declined" | "more_info",
  token: string,
) {
  return requestWithAuth<{ success: boolean; data: unknown }>(
    `/experts/opportunities/${opportunityId}/status`,
    token,
    { method: "PATCH", body: JSON.stringify({ status }) },
  );
}


// Categories are managed in Settings -> Categories and read here without a
// session: the quiz and the expert application are both public pages.
export async function getServiceCategories(): Promise<ServiceCategory[]> {
  const response = await fetch(`${getApiBaseUrl()}/categories`, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error("Failed to load categories.");
  }
  const parsed = (await response.json()) as { success: boolean; data: ServiceCategory[] };
  return parsed.data || [];
}

export async function getSpecializationOptions(): Promise<string[]> {
  const response = await fetch(`${getApiBaseUrl()}/categories/specializations`, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error("Failed to load specializations.");
  }
  const parsed = (await response.json()) as { success: boolean; data: string[] };
  return parsed.data || [];
}

// ---------------------------------------------------------------------------
// Lead trust: customer email verification, suspicious lead reporting, and
// per-provider notification preferences. Backed by /api/trust.
// ---------------------------------------------------------------------------

/**
 * The five reasons are fixed server-side in lead-trust.service.js. They are
 * mirrored here rather than fetched because the labels are copy, not data, and
 * a mismatch fails loudly in the type checker instead of silently at runtime.
 */
export const SUSPICIOUS_LEAD_REASONS = [
  { value: "fake_customer", label: "Suspected fake customer or impersonation" },
  { value: "payment_scam", label: "Suspicious payment request or possible scam" },
  { value: "repeated_abusive", label: "Repeated or abusive requests" },
  { value: "harassment", label: "Harassment or inappropriate communication" },
  { value: "other", label: "Other suspicious activity" },
] as const;

export type SuspiciousLeadReason = (typeof SUSPICIOUS_LEAD_REASONS)[number]["value"];

export type LeadAlertMode = "immediate" | "daily_summary" | "off";

export interface NotificationPreferences {
  expert_id: string;
  lead_alerts: LeadAlertMode;
  daily_summary_last_sent_at: string | null;
}

export async function reportSuspiciousLead(
  params: {
    introductionRequestId: string;
    reason: SuspiciousLeadReason;
    notes?: string;
  },
  token: string,
) {
  return requestWithAuth<{ success: boolean; message: string; data: unknown }>(
    "/trust/suspicious-leads",
    token,
    { method: "POST", body: JSON.stringify(params) },
  );
}

export async function getMyNotificationPreferences(token: string) {
  return requestWithAuth<{ success: boolean; data: { preferences: NotificationPreferences } }>(
    "/trust/notification-preferences",
    token,
  );
}

export async function updateMyNotificationPreferences(leadAlerts: LeadAlertMode, token: string) {
  return requestWithAuth<{
    success: boolean;
    message: string;
    data: { preferences: NotificationPreferences };
  }>("/trust/notification-preferences", token, {
    method: "PATCH",
    body: JSON.stringify({ leadAlerts }),
  });
}

/**
 * Public: the customer has no account at this point in the quiz. The response
 * reports whether the email actually went out, because an unconfigured mail
 * service must not look like a delivered code.
 */
export async function startCustomerEmailVerification(email: string) {
  return postJson<{
    success: boolean;
    message: string;
    data: { verificationId: string; expiresAt: string; delivered: boolean };
  }>("/trust/verify-email/start", { email });
}

export function customerProof(email: string) {
  const key = "sl-proof-" + email.trim().toLowerCase();
  const until = sessionStorage.getItem(key + "-until");
  if (until && Date.now() >= Number(until)) {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem(key + "-until");
    return "";
  }
  return sessionStorage.getItem(key) || "";
}

export async function confirmCustomerEmailVerification(email: string, code: string) {
  const result = await postJson<{ data: { verificationProof: string } }>("/trust/verify-email/confirm", { email, code });
  const key = "sl-proof-" + email.trim().toLowerCase();
  sessionStorage.setItem(key, result.data.verificationProof);
  sessionStorage.setItem(key + "-until", String(Date.now() + 2 * 60 * 60 * 1000));
  return result;
}

// ---------------------------------------------------------------------------
// Service menu (Priority 2). A provider's list of services and prices, for the
// trades that work from a price list rather than issuing quotations.
// ---------------------------------------------------------------------------

export async function getMyServiceMenu(token: string) {
  return requestWithAuth<{ success: boolean; data: { items: ServiceMenuItem[] } }>(
    "/service-menu/mine",
    token,
  );
}

export async function createServiceMenuItem(payload: ServiceMenuItemInput, token: string) {
  return requestWithAuth<{ success: boolean; message: string; data: ServiceMenuItem }>(
    "/service-menu/mine",
    token,
    { method: "POST", body: JSON.stringify(payload) },
  );
}

export async function updateServiceMenuItem(
  itemId: string,
  payload: ServiceMenuItemInput,
  token: string,
) {
  return requestWithAuth<{ success: boolean; message: string; data: ServiceMenuItem }>(
    `/service-menu/mine/${itemId}`,
    token,
    { method: "PATCH", body: JSON.stringify(payload) },
  );
}

export async function deleteServiceMenuItem(itemId: string, token: string) {
  return requestWithAuth<{ success: boolean; message: string; data: { id: string } }>(
    `/service-menu/mine/${itemId}`,
    token,
    { method: "DELETE" },
  );
}

export async function reorderServiceMenu(orderedIds: string[], token: string) {
  return requestWithAuth<{ success: boolean; message: string; data: { items: ServiceMenuItem[] } }>(
    "/service-menu/mine/order",
    token,
    { method: "PATCH", body: JSON.stringify({ orderedIds }) },
  );
}

/** Public: a provider's published menu. Active items only. */
export async function getPublicServiceMenu(expertId: string) {
  const response = await fetch(`${getApiBaseUrl()}/service-menu/${encodeURIComponent(expertId)}`, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error("Could not load that service menu.");
  const parsed = (await response.json()) as { success: boolean; data: { items: ServiceMenuItem[] } };
  return parsed.data.items || [];
}

export async function appointmentTimes(expertId:string,serviceId:string,date:string) {
  const params = new URLSearchParams({expertId,serviceId,date});
  const response = await fetch(getApiBaseUrl()+"/calendar/times?"+params.toString(),{cache:"no-store"});
  if (!response.ok) throw new Error("Could not load times. Try again shortly.");
  return (await response.json()).data.slots as {startsAt:string;endsAt:string}[];
}
export function requestAppointment(expertId:string,serviceId:string,date:string,startsAt:string,submission:AssessmentSubmission) {
  const email=submission.lead.workEmail;
  return postJson("/calendar/requests",{expertId,serviceId,date,startsAt,email,assessmentId:submission.assessmentId,verificationProof:customerProof(email)});
}

// --- "Describe What You Need" (AI intake) -----------------------------------

export interface AiIntakeOption {
  id: string;
  label: string;
}

export interface AiIntakeCatalogue {
  audiences: AiIntakeOption[];
  categories: AiIntakeOption[];
  urgency: AiIntakeOption[];
  budget: AiIntakeOption[];
  location: AiIntakeOption[];
}

export interface AiIntakeSuggestion {
  audience: string | null;
  category: string | null;
  urgency: string | null;
  budget: string | null;
  location: string | null;
  confidence: number | null;
}

export type AiIntakeResult =
  | { available: true; suggestion: AiIntakeSuggestion; dropped: string[] }
  | { available: false; reason: string };

/**
 * Asks the backend to read a free-text description.
 *
 * NEVER THROWS. Every failure -- network, server, malformed body -- resolves to
 * { available: false }, because the caller's response to a failure is always
 * the same: show the questionnaire. A rejected promise would turn a recoverable
 * situation into a dead end, and a dead end here loses the enquiry.
 */
export async function requestAiSuggestion(
  description: string,
  catalogue: AiIntakeCatalogue,
): Promise<AiIntakeResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/ai/suggest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description, catalogue }),
    });

    if (!response.ok) {
      return { available: false, reason: response.status === 429 ? "rate_limited" : "request_failed" };
    }

    const parsed = (await response.json()) as { success?: boolean; data?: AiIntakeResult };
    if (!parsed?.data) return { available: false, reason: "empty_response" };
    return parsed.data;
  } catch {
    return { available: false, reason: "network_error" };
  }
}
