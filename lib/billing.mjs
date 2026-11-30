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
import { tomlKeyPaths, TomlSyntaxError } from "./toml-keys.mjs";

// Removed from every Claude/Codex child in subscription mode: every
// ANTHROPIC_* and OPENAI_* variable (keys, tokens, base URLs, profiles such as
// ANTHROPIC_PROFILE, federation settings), every CLAUDE_CODE_USE_* provider
// switch, and the named extras. Matched case-insensitively.
export const BILLING_ENV_PREFIXES = Object.freeze(["ANTHROPIC_", "OPENAI_", "CLAUDE_CODE_USE_"]);
export const BILLING_ENV = Object.freeze([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "AWS_BEARER_TOKEN_BEDROCK",
]);
export function isBillingVar(name) {
  const key = String(name).toUpperCase();
  return BILLING_ENV.includes(key) || BILLING_ENV_PREFIXES.some((p) => key.startsWith(p));
}

export const BILLING_MODES = Object.freeze(["subscription", "api"]);

export function billingModeOf(roomCfg) {
  return roomCfg && roomCfg.billing === "api" ? "api" : "subscription";
}

export function subscriptionEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (isBillingVar(key)) delete out[key]; // Windows keys are case-insensitive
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
    // Fixed wording: the method the CLI reported never reaches the transcript.
    return { ok: false, reason: "Claude is signed in, but not with a claude.ai subscription" };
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

// Extra CLI args in subscription mode: an allowlist of flags that cannot
// change how the CLI signs in, which provider it uses, or which settings it
// loads (--settings, -c/--config, --profile, --oss ... are all refused).
// A token that does not start with "-" is the value of the flag before it.
export const SUBSCRIPTION_SAFE_FLAGS = Object.freeze({
  claude: Object.freeze(["--permission-mode", "--model", "--allowedTools", "--allowed-tools",
    "--disallowedTools", "--disallowed-tools", "--add-dir"]),
  codex: Object.freeze(["-m", "--model"]),
});
export function billingArgsConflict(provider, extraArgs) {
  const safe = SUBSCRIPTION_SAFE_FLAGS[provider];
  if (!safe) return null;
  let afterFlag = false;
  for (const raw of (extraArgs || []).map((v) => String(v))) {
    if (!raw.startsWith("-")) {
      if (!afterFlag) return `Extra CLI arg "${raw.slice(0, 40)}" is not allowed with subscription billing`;
      afterFlag = false;
      continue;
    }
    const name = raw.startsWith("--") ? raw.split("=", 1)[0] : raw;
    if (!safe.includes(name)) {
      return `Extra CLI arg ${name.slice(0, 40)} is not allowed with subscription billing — it could change how the CLI signs in or which settings it uses`;
    }
    afterFlag = !raw.includes("=");
  }
  return null;
}

// ---- Configuration layers (P1 review r2) ----------------------------------
// The sign-in check and the turn must run under one known configuration.
// Environment variables are stripped, but each CLI also reads settings files
// that can bring back a key or switch the provider. Parley reads the layers
// it knows and refuses to launch when one of them could change sign-in or
// the provider, or cannot be read.
//
// What this does NOT guarantee (stated limits):
//   - settings layers this list does not know about (a future CLI version, an
//     enterprise policy stored elsewhere) are not inspected;
//   - settings files ARE read again right before the spawn and the turn is
//     refused if any was added, removed or edited during the check; what
//     changes after the spawn, or in the milliseconds between that re-read
//     and the spawn, is not detected, nor is a login changed outside Parley
//     after its check;
//   - Codex configs are read with a strict subset TOML 1.0 reader
//     (lib/toml-keys.mjs): escaped key names are decoded, invalid TOML (a key
//     set twice, leading zeros ...) and anything outside the subset is
//     refused, not guessed; key names are matched case-insensitively;
//     dates/times and integers beyond 64 bits are outside the subset and
//     refused; test/toml-diff.mjs checks in CI that every text the reader
//     accepts is valid TOML to Python's tomllib with the same key paths;
//   - the CLIs' own behaviour: Parley trusts what `auth status` /
//     `login status` report.

// Claude settings.json layers: user, project (each folder from the working
// folder up), and the managed policy file. `text` null = absent.
const CLAUDE_AUTH_KEYS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh",
  "forceLoginMethod", "forceLoginOrgUUID"];
export function claudeSettingsVerdict(files) {
  for (const { label, text } of files) {
    if (text === null) continue;
    if (typeof text !== "string") return { ok: false, reason: `a Claude settings file (${label}) could not be read` };
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { ok: false, reason: `a Claude settings file (${label}) is not valid JSON` }; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: `a Claude settings file (${label}) is not a settings object` };
    }
    const key = CLAUDE_AUTH_KEYS.find((k) => Object.prototype.hasOwnProperty.call(parsed, k));
    if (key) return { ok: false, reason: `a Claude settings file (${label}) sets ${key}, which can change how Claude signs in` };
    const env = parsed.env && typeof parsed.env === "object" ? Object.keys(parsed.env) : [];
    if (env.some((k) => isBillingVar(k))) {
      return { ok: false, reason: `a Claude settings file (${label}) sets billing environment variables` };
    }
  }
  return { ok: true, reason: "no Claude settings change sign-in or provider" };
}

// Codex config.toml layers: user (CODEX_HOME) and project (.codex/config.toml
// in each folder from the working folder up). Each file is parsed for its
// KEYS (lib/toml-keys.mjs); a key path that touches provider, profile or
// sign-in stops the seat, wherever it sits (top level, a table, a dotted key,
// an inline table). Words inside values do not count. A file Parley cannot
// parse is refused too: "cannot confirm" is never treated as safe.
export const CODEX_AUTH_KEYS = Object.freeze(["model_provider", "model_providers", "profile", "profiles",
  "forced_login_method", "preferred_auth_method", "chatgpt_base_url", "openai_base_url", "base_url",
  "env_key", "experimental_bearer_token", "bearer_token", "http_headers", "env_http_headers",
  "requires_openai_auth", "wire_api", "query_params"]);
export function codexBillingConfigVerdict(files) {
  for (const { label, text } of files) {
    if (text === null) continue;
    if (typeof text !== "string") return { ok: false, reason: `a Codex config file (${label}) could not be read` };
    let paths;
    try { paths = tomlKeyPaths(text); } catch (e) {
      if (!(e instanceof TomlSyntaxError)) throw e;
      return { ok: false, reason: `a Codex config file (${label}) could not be parsed, so its sign-in settings cannot be confirmed` };
    }
    if (paths.some((path) => path.some((seg) => CODEX_AUTH_KEYS.includes(seg.toLowerCase())))) {
      // Fixed wording: no setting name or value reaches the transcript.
      return { ok: false, reason: `a Codex config file (${label}) sets a provider, profile or sign-in option` };
    }
  }
  return { ok: true, reason: "no Codex config changes sign-in or provider" };
}
