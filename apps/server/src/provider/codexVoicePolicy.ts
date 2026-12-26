import type * as CodexSchema from "effect-codex-app-server/schema";

// Codex reports the credential and plan independently. Never infer a plan from
// the presence of a stored login, and keep metered and unknown plans closed.
const subscriptionPlans = new Set([
  "go",
  "plus",
  "pro",
  "prolite",
  "promax",
  "team",
  "business",
  "self_serve_business_prolite",
  "enterprise",
  "edu",
  "edu_plus",
  "edu_pro",
]);

export function isVoiceSubscriptionPlan(plan: string | null | undefined): boolean {
  return plan != null && subscriptionPlans.has(plan);
}

export function hasVoiceSubscription(
  account: CodexSchema.V2GetAccountResponse,
  config: CodexSchema.V2Config | undefined,
): boolean {
  return (
    account.requiresOpenaiAuth === true &&
    account.account?.type === "chatgpt" &&
    isVoiceSubscriptionPlan(account.account.planType) &&
    config !== undefined &&
    (config.model_provider ?? "openai") === "openai" &&
    !config.openai_base_url &&
    !config.experimental_realtime_webrtc_call_base_url &&
    !config.experimental_realtime_ws_base_url &&
    (config.chatgpt_base_url == null ||
      config.chatgpt_base_url === "https://chatgpt.com/backend-api" ||
      config.chatgpt_base_url === "https://chatgpt.com/backend-api/") &&
    (config.forced_login_method ?? "chatgpt") === "chatgpt"
  );
}

/** A positive credit balance never counts as remaining included usage. */
export function voiceLimitReached(limits: CodexSchema.V2RateLimitSnapshot): boolean {
  return (
    limits.rateLimitReachedType != null ||
    limits.spendControlReached === true ||
    (limits.primary?.usedPercent ?? 0) >= 100 ||
    (limits.secondary?.usedPercent ?? 0) >= 100
  );
}
