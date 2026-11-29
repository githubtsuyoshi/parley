// Hardening P3: when may a Talk room resume a Codex session?
//
// `codex exec resume` takes no --sandbox, so a resumed Talk turn relies on
// -c sandbox_mode="read-only" (plus -c approval_policy="never"). That was
// checked against the real CLI with verify_codex_talk_resume.py: the same
// thread resumed and a write was denied. Only the CLI version and OS checked
// that way are trusted; any other version starts a new conversation each turn.
//
// Verified 2026-11-29: Codex CLI 0.171.0 on Windows 10.
export const DEFAULT_VERIFIED = ["0.171.0@win32"];

// "<version>@<platform>" entries, comma-separated. "*" (test suites only)
// accepts any CLI without asking it for a version.
export function parseVerifiedList(envValue) {
  if (envValue === undefined || envValue === null) return [...DEFAULT_VERIFIED];
  return String(envValue).split(",").map((v) => v.trim()).filter(Boolean);
}

export function acceptsAnyVersion(list) {
  return list.includes("*");
}

// `codex --version` prints e.g. "codex-cli 0.171.0". Anything else is unknown.
export function parseCodexVersion(exitCode, stdout) {
  if (exitCode !== 0) return null;
  const m = /^codex-cli\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*$/m.exec(String(stdout || ""));
  return m ? m[1] : null;
}

export function talkResumeVerified(version, platform, list) {
  if (acceptsAnyVersion(list)) return true;
  return !!version && list.includes(`${version}@${platform}`);
}
