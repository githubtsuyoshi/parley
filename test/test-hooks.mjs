// Test-only hooks for Parley. Loaded solely by the test suites, which start
// the server as `node --import <this file> parley.mjs ...`. Production
// launches never load it, so these substitutions cannot happen there.
//
// Hardening P3: the fake CLI's version counts as verified for Talk resume
// (on this OS), and the Codex config file is one the suite controls
// (PARLEY_TEST_CODEX_CONFIG, default: a path that does not exist).
import os from "node:os";
import path from "node:path";

globalThis.__parleyTestHooks = Object.freeze({
  codexTalkResumeVerified: Object.freeze([`0.0.0-fake@${process.platform}`]),
  codexConfigFile: process.env.PARLEY_TEST_CODEX_CONFIG ||
    path.join(os.tmpdir(), `parley-test-no-codex-config-${process.pid}`, "config.toml"),
});
