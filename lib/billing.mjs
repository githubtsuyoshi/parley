// Hardening P1: keep Claude and Codex seats on the user's subscription.
//
// A CLI that finds an API key in its environment (or is told to use a cloud
// provider) bills that account instead of the subscription, silently. In the
// default "subscription" billing mode Parley therefore:
//   1. starts every Claude/Codex child without the variables below, and
//   2. before each launch, asks the same executable -- with the same child
//      environment and working folder -- how it is signed in, and starts the
//      turn only on the exact subscription answer. Anything else (an API key,
//      an unknown method, an error, a timeout) stops the seat.
// A room may opt into API billing explicitly (billing: "api"); then neither
// step applies.

// Removed from every Claude/Codex child in subscription mode.
export const BILLING_ENV = Object.freeze([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL",
]);

export const BILLING_MODES = Object.freeze(["subscription", "api"]);

export function billingModeOf(roomCfg) {
  return roomCfg && roomCfg.billing === "api" ? "api" : "subscription";
}

export function subscriptionEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (BILLING_ENV.includes(key.toUpperCase())) delete out[key]; // Windows keys are case-insensitive
  }
  return out;
}

// `claude auth status --json`: only a signed-in claude.ai (subscription)
// login passes. The rest of the JSON (email, organisation) is not kept.
export function claudeAuthVerdict(exitCode, stdout) {
  if (exitCode !== 0) return { ok: false, reason: "`claude auth status` failed" };
  let parsed;
  try { parsed = JSON.parse(String(stdout || "")); } catch { return { ok: false, reason: "`claude auth status` gave no readable answer" }; }
  if (!parsed || parsed.loggedIn !== true) return { ok: false, reason: "Claude is not signed in" };
  if (parsed.authMethod !== "claude.ai") {
    return { ok: false, reason: `Claude is signed in with ${typeof parsed.authMethod === "string" ? `"${parsed.authMethod.slice(0, 20)}"` : "an unknown method"}, not a claude.ai subscription` };
  }
  return { ok: true, reason: "claude.ai subscription" };
}

// `codex login status`: only the exact ChatGPT line of the tested CLI passes.
export const CODEX_SUBSCRIPTION_STATUS = "Logged in using ChatGPT";
export function codexLoginVerdict(exitCode, stdout) {
  if (exitCode !== 0) return { ok: false, reason: "`codex login status` failed or reports no login" };
  const lines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1 && lines[0] === CODEX_SUBSCRIPTION_STATUS) return { ok: true, reason: "ChatGPT subscription" };
  return { ok: false, reason: "Codex is not signed in with a ChatGPT subscription" };
}
