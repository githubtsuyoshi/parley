// Hardening P3: when may a Talk room resume a Codex session?
//
// `codex exec resume` takes no --sandbox, so a resumed Talk turn relies on
// -c sandbox_mode="read-only" (plus -c approval_policy="never"). That was
// checked against the real CLI with verify_codex_talk_resume.py: the same
// thread resumed and a write was denied. Only what was checked that way is
// trusted, and anything Parley cannot confirm starts a new conversation:
//   - the CLI version and OS (VERIFIED_CODEX_TALK_RESUME, fixed in code --
//     there is no environment override in production);
//   - the user's Codex config: the check ran with no sandbox-, approval-,
//     profile- or Windows-related settings in config.toml, so any such
//     setting, or an unreadable file, means "not the verified setup";
//   - the launch shape: no Extra CLI args and no attachment (--add-dir).
//
// Status (2026-11-29): EMPTY -- no Talk resume in production.
// A real-CLI check passed on Codex CLI 0.171.0 / Windows 10 (same thread
// resumed, write denied), but its record holds no effective sandbox
// configuration, and Codex merges several config layers (user config.toml,
// trusted-project config, ...), so the setup it ran under cannot be matched
// against a user's setup later. Re-verify with a record of the effective
// sandbox configuration (no secrets), then add "<version>@<platform>" here
// together with a check of that configuration.
export const VERIFIED_CODEX_TALK_RESUME = Object.freeze([]);

// `codex --version` prints e.g. "codex-cli 0.171.0". Anything else is unknown.
export function parseCodexVersion(exitCode, stdout) {
  if (exitCode !== 0) return null;
  const m = /^codex-cli\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*$/m.exec(String(stdout || ""));
  return m ? m[1] : null;
}

export function talkResumeVerified(version, platform, list = VERIFIED_CODEX_TALK_RESUME) {
  return !!version && list.includes(`${version}@${platform}`);
}

// Settings in config.toml that could change how a resumed turn is sandboxed
// or approved. Matched conservatively: any line that mentions one of these
// words outside a comment counts.
// No word boundaries: `windows_sandbox` must count too.
const CONFIG_RISK = /(sandbox|approval|profile|windows|elevat|writable_roots|network_access|full[-_]auto|dangerously|yolo)/i;

// { ok, reason } for the text of config.toml. `null` text means the file does
// not exist (Codex defaults). `undefined` means it could not be read.
export function codexConfigVerdict(text) {
  if (text === null) return { ok: true, reason: "no user config (defaults)" };
  if (typeof text !== "string") return { ok: false, reason: "the config could not be read" };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (line && CONFIG_RISK.test(line)) {
      // Fixed wording: the setting's name or value (paths, internal values)
      // must never reach the room's transcript.
      return { ok: false, reason: "a sandbox, approval, profile or Windows setting is present" };
    }
  }
  return { ok: true, reason: "no sandbox, approval, profile or Windows setting" };
}
