// Test-only hooks for Parley. Loaded solely by the test suites, which start
// the server as `node --import <this file> parley.mjs ...`. Production
// launches never load it, so these substitutions cannot happen there.
//
// Hardening P3: the fake CLI's version counts as verified for Talk resume
// (on this OS), and the Codex config file is one the suite controls
// (PARLEY_TEST_CODEX_CONFIG, default: a path that does not exist).
// Hardening P1: likewise the Claude user and managed settings layers.
import os from "node:os";
import path from "node:path";

globalThis.__parleyTestHooks = Object.freeze({
  codexTalkResumeVerified: Object.freeze([`0.0.0-fake@${process.platform}`]),
  codexConfigFile: process.env.PARLEY_TEST_CODEX_CONFIG ||
    path.join(os.tmpdir(), `parley-test-no-codex-config-${process.pid}`, "config.toml"),
  // Hardening P1: the user and managed Claude settings layers the suite
  // controls (PARLEY_TEST_CLAUDE_CONFIG_DIR; default: folders that do not exist).
  claudeConfigDir: process.env.PARLEY_TEST_CLAUDE_CONFIG_DIR ||
    path.join(os.tmpdir(), `parley-test-no-claude-config-${process.pid}`),
  claudeManagedSettings: path.join(os.tmpdir(), `parley-test-no-claude-managed-${process.pid}`, "managed-settings.json"),
  // Hardening P6 stage 1: a shorter "stop requested -> reap failed" deadline,
  // so a test can watch it pass (PARLEY_TEST_REAP_DEADLINE_MS, default 4 s).
  // UI audit r2: [[find, replace], ...] applied to the served /ui/app.js, so a
  // test can prove the injection detectors fail on a deliberately broken build.
  uiPatch: process.env.PARLEY_TEST_UI_PATCH ? JSON.parse(process.env.PARLEY_TEST_UI_PATCH) : null,
  reapDeadlineMs: Number(process.env.PARLEY_TEST_REAP_DEADLINE_MS) || 4000,
  // P6 r2: make the kill command slow for one named room, to show the deadline
  // runs from the stop request and the server keeps answering meanwhile.
  slowKill: Object.freeze({ room: "p6slowkill", ms: 7000 }),
  // P6 r3: the CLI is killed at once but the stop command keeps running 6 s.
  lingerKill: Object.freeze([Object.freeze({ room: "p6killorder", ms: 6000 }),
    // P6 r4: shorter than the 3 s grace, so the waiting turn does launch.
    Object.freeze({ room: "p6cfgwait", ms: 2000 })]),
});
