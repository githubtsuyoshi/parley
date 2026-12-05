import { test } from "node:test";
import assert from "node:assert/strict";
import { newCapEdges, publicRelayRun, normalizeHopBudget, requireMessageHopBudget, resolveRelaySafetyLimit } from "../lib/budget-policy.mjs";
import { relayAllowanceNote } from "../lib/budget-prompts.mjs";
import { createCausalCoordinator } from "../lib/causal-coordinator.mjs";
import { BILLING_ENV, billingModeOf, subscriptionEnv, claudeAuthVerdict, codexLoginVerdict, billingArgsConflict, isBillingVar,
  claudeSettingsVerdict, codexBillingConfigVerdict } from "../lib/billing.mjs";
import { tomlKeyPaths, TomlSyntaxError } from "../lib/toml-keys.mjs";
import { findPython, corpus as tomlCorpus, compare as compareToml } from "./toml-diff.mjs";
import { VERIFIED_CODEX_TALK_RESUME, parseCodexVersion, talkResumeVerified, codexConfigVerdict } from "../lib/codex-talk-resume.mjs";

function fixture({ budget = 0, overrides = {} } = {}) {
  const room = { generation: 1, entries: [], state: { agents: { a: { cursor: 0 }, b: { cursor: 0 } } } };
  const chain = { stopped: false };
  const outcomes = [], launches = [];
  let used = 0;
  const deps = {
    HOP_SAFETY_HOPS: 4, relayUsed: () => used,
    findHopTarget: (_room, entry) => entry.target,
    persistLurkOutcome: (_room, target, range, reason) => outcomes.push({ target, ...range, reason }),
    isEntryResult: (e) => !!e?.n, otherSeat: (_room, author) => author === "a" ? "b" : "a",
    withdrawnFrom: () => false, chainHalted: () => chain.stopped,
    isAsleep: () => false, noteSleepSkip: () => {}, seatOccupied: () => false,
    waitForHopSeat: async () => true, broadcast: () => {}, roomSummary: () => ({}),
    runHopTurn: async (_room, target, trigger, rootN, scope, opts) => {
      launches.push(opts.onLaunch?.());
      room.state.agents[target].cursor = trigger.n;
      return null;
    },
    recordRelayLaunch: () => ++used,
    HOP_FAILED: Symbol(), STEP_STOPPED: Symbol(), SEAT_ASLEEP: Symbol(),
    deliverCausalAnswer: async () => ({ seen: false, entry: null }),
    causalAnswerRange: (reply) => ({ sinceN: reply.n, throughN: reply.n, triggerN: reply.n }),
    appendEntry: (_room, entry) => { room.entries.push(entry); return entry; },
    CAUSAL_CONTINUATION_INSTRUCTION: "continuation",
    ...overrides,
  };
  const make = () => createCausalCoordinator(deps, room, {
    userTurn: { n: 1, target: "a" }, chain, gen: 1,
    relayPolicy: { hopBudget: budget, source: "message" },
    hopRun: { used },
  });
  return { room, chain, outcomes, launches, deps, make };
}
const request = (n = 2) => ({ n, kind: "agent", author: "a", target: "b" });

test("cap before Stop survives, pending chime stops, finalization is terminal and idempotent", async () => {
  const f = fixture(); const c = f.make();
  c.enqueueInitial([request()]); await c.settle();
  assert.equal(f.room.entries.length, 0, "caps wait only until coordinator completion");
  c.enqueueLurks([{ n: 3, kind: "agent", author: "b", target: "a" }]);
  f.chain.stopped = true; await c.settle(); c.finalize(); c.finalize();
  c.enqueueInitial([request(4)]); await c.settle();
  assert.deepEqual(f.room.entries[0].meta.relayCap.dropped, [{ n: 2, target: "b" }]);
  assert.deepEqual(f.outcomes.map((e) => [e.triggerN, e.reason]), [[3, "request-stopped"]]);
  assert.equal(f.room.entries.length, 1); assert.equal(f.launches.length, 0);
});

test("Stop before launch disposes request without inventing a cap", async () => {
  const f = fixture(); const c = f.make(); c.enqueueInitial([request()]);
  f.chain.stopped = true; await c.settle(); c.finalize();
  assert.equal(f.outcomes[0].reason, "request-stopped");
  assert.equal(f.room.entries.length, 0); assert.equal(f.launches.length, 0);
});

test("replaced generation writes no pending or capped artifacts", async () => {
  const f = fixture(); const c = f.make(); c.enqueueInitial([request()]); await c.settle();
  c.enqueueLurks([{ ...request(3), author: "b", target: "a" }]);
  f.room.generation++; c.finalize();
  assert.deepEqual(f.room.entries, []); assert.deepEqual(f.outcomes, []);
});

test("unexpected launch exception disposes active and queued work without restarting", async () => {
  let calls = 0;
  const f = fixture({ budget: 2, overrides: { runHopTurn: async () => { calls++; throw Error("fixture staging failure"); } } });
  const c = f.make(); c.enqueueInitial([request(2), request(3)]);
  await assert.rejects(c.settle(), /fixture staging failure/); c.finalize(); c.finalize(); await c.settle();
  assert.equal(calls, 1);
  assert.deepEqual(f.outcomes.map((e) => [e.triggerN, e.reason]), [[2, "request-failed"], [3, "request-failed"]]);
});

test("unexpected answer exception retains an explicit failed answer disposition", async () => {
  const f = fixture({ budget: 1 });
  f.deps.runHopTurn = async (_r, target, trigger, _root, _scope, opts) => {
    opts.onLaunch(); f.room.state.agents[target].cursor = trigger.n;
    return { n: 3, kind: "agent", author: target };
  };
  f.deps.deliverCausalAnswer = async () => { throw Error("answer failure"); };
  const c = f.make(); c.enqueueInitial([request()]);
  await assert.rejects(c.settle(), /answer failure/); c.finalize();
  assert.equal(f.outcomes[0].reason, "closure-failed"); assert.equal(f.outcomes[0].triggerN, 3);
});

test("successful final pass charges exactly once and produces no cap", async () => {
  const f = fixture({ budget: 1 }); const c = f.make();
  c.enqueueInitial([request()]); await c.settle(); c.finalize();
  assert.deepEqual(f.launches, [{ rootN: 1, triggerEntryN: 2, index: 1, budget: 1, limit: 1, source: "message" }]);
  assert.deepEqual(f.room.entries, []); assert.deepEqual(f.outcomes, []);
});

test("recovered coordinators durably deduplicate old cap edges, allow new ones, and honor later cursors", async () => {
  const f = fixture();
  for (const ns of [[2], [2, 3]]) {
    const c = f.make(); c.enqueueInitial(ns.map(request)); await c.settle(); c.finalize();
  }
  assert.deepEqual(f.room.entries.map((e) => e.meta.relayCap.dropped), [[{ n: 2, target: "b" }], [{ n: 3, target: "b" }]]);
  const c = f.make(); c.enqueueInitial([request(4)]); await c.settle();
  f.room.state.agents.b.cursor = 4; c.finalize(); assert.equal(f.room.entries.length, 2);
});

test("cap identity is first wins; only root, budget, source and policy identity conflict", () => {
  const prior = { rootN: 1, budget: -1, source: "room", used: 4, limit: 4, dropped: [{ n: 2, target: "b" }] };
  const entries = [{ meta: { relayCap: prior } }]; let conflicts = 0;
  assert.deepEqual(newCapEdges(entries, prior.dropped, { ...prior, used: 25, limit: 25 }, () => conflicts++), []);
  assert.equal(conflicts, 0);
  for (const change of [{ rootN: 2 }, { budget: 3 }, { source: "message" }, { policyId: "new" }]) {
    newCapEdges(entries, prior.dropped, { ...prior, ...change }, () => conflicts++);
  }
  assert.equal(conflicts, 4);
});

test("public relay projection never spreads internal coordinator properties", () => {
  assert.deepEqual(Object.keys(publicRelayRun({ id: "d1", secret: "internal", chain: {} })),
    ["id", "rootN", "used", "budget", "limit", "source", "phase", "accounting"]);
  assert.equal(normalizeHopBudget("4"), 4); assert.throws(() => requireMessageHopBudget(9));
});

test("the process safety ceiling is always a finite positive safe integer", () => {
  for (const raw of ["Infinity", "NaN", "1.5", "0", "-4", undefined, "999999999999999999999"]) {
    assert.equal(resolveRelaySafetyLimit(raw), 25);
  }
  assert.equal(resolveRelaySafetyLimit("1"), 2);
  assert.equal(resolveRelaySafetyLimit("4"), 4);
});

test("dynamic prompt contract distinguishes Solo, zero structural delivery and recovered safety boundaries", () => {
  assert.match(relayAllowanceNote({ solo: true }, 0, 4, { root: true }), /Solo mode/);
  assert.match(relayAllowanceNote({ budget: 0 }, 0, 4, { root: true }), /Separately owed sibling delivery/);
  assert.equal(relayAllowanceNote({ budget: -1 }, 0, 2, { root: true }), null);
  for (const [used, remaining] of [[2, 2], [3, 1], [4, 0]]) {
    const note = relayAllowanceNote({ budget: -1 }, used, 4, { root: true });
    assert.match(note, new RegExp(`${remaining} charged continuation`));
    assert.match(note, /shared across both seats and not reserved per seat/);
    assert.match(note, /new message/);
  }
  assert.match(relayAllowanceNote({ budget: -1 }, 1, 2, { charged: true }), /1 charged continuation remains after this turn/);
});

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeLoggedIn } from "../lib/claude-auth.mjs";

function fakeClaude(body) {
  const file = join(mkdtempSync(join(tmpdir(), "parley-auth-")), "claude.mjs");
  writeFileSync(file, body);
  return { cmd: process.execPath, pre: [file] };
}

test("claude auth: reads loggedIn whatever the exit code", async () => {
  assert.equal(await claudeLoggedIn(fakeClaude(`process.stdout.write(JSON.stringify({ loggedIn: true }));`)), true);
  assert.equal(await claudeLoggedIn(fakeClaude(`process.stdout.write(JSON.stringify({ loggedIn: false })); process.exit(1);`)), false);
});

test("claude auth: an older CLI or a missing binary is unknown, not logged out", async () => {
  assert.equal(await claudeLoggedIn(fakeClaude(`process.stderr.write("error: unknown command 'auth'"); process.exit(1);`)), null);
  assert.equal(await claudeLoggedIn({ cmd: join(tmpdir(), "no-such-claude-binary"), pre: [] }), null);
});

// Hardening P3: which Codex CLI versions may resume a session in a Talk room.
test("P3: only the verified Codex CLI version and OS may resume in Talk", () => {
  // Production: no Talk resume until a re-verification records the effective
  // sandbox configuration.
  assert.deepEqual([...VERIFIED_CODEX_TALK_RESUME], []);
  assert.ok(Object.isFrozen(VERIFIED_CODEX_TALK_RESUME));
  assert.equal(talkResumeVerified("0.171.0", "win32"), false);
  assert.equal(talkResumeVerified("0.171.0", "win32", ["0.171.0@win32"]), true);
  assert.equal(talkResumeVerified("0.171.0", "linux"), false);
  assert.equal(talkResumeVerified("0.171.0", "darwin"), false);
  assert.equal(talkResumeVerified("0.172.0", "win32"), false);
  assert.equal(talkResumeVerified("0.170.9", "win32"), false);
  assert.equal(talkResumeVerified(null, "win32"), false);
  assert.equal(talkResumeVerified("0.171.0", "win32", []), false);
  assert.equal(talkResumeVerified("0.171.0", "linux", ["0.171.0@win32"]), false);
  assert.equal(talkResumeVerified("0.172.0", "win32", ["0.171.0@win32"]), false);
  assert.equal(talkResumeVerified(null, "win32", ["*"]), false);
  assert.equal(talkResumeVerified("*", "win32", ["*"]), false);
});

test("P3: codex --version output is parsed strictly", () => {
  assert.equal(parseCodexVersion(0, "codex-cli 0.171.0\n"), "0.171.0");
  assert.equal(parseCodexVersion(0, "codex-cli 0.171.0\r\n"), "0.171.0");
  assert.equal(parseCodexVersion(0, "codex-cli 0.0.0-fake\n"), "0.0.0-fake");
  assert.equal(parseCodexVersion(1, "codex-cli 0.171.0\n"), null);
  assert.equal(parseCodexVersion(0, "codex 0.171.0\n"), null);
  assert.equal(parseCodexVersion(0, "codex-cli\n"), null);
  assert.equal(parseCodexVersion(0, "codex-cli 0.171\n"), null);
  assert.equal(parseCodexVersion(0, ""), null);
  assert.equal(parseCodexVersion(0, undefined), null);
});

test("P3: only a Codex config without sandbox/approval/profile/Windows settings counts as verified", () => {
  assert.equal(codexConfigVerdict(null).ok, true);              // no config.toml: defaults
  assert.equal(codexConfigVerdict(undefined).ok, false);        // unreadable
  assert.equal(codexConfigVerdict("").ok, true);
  assert.equal(codexConfigVerdict('model = "gpt-5"\n# sandbox_mode = "x" (comment)\n').ok, true);
  for (const risky of [
    'sandbox_mode = "workspace-write"',
    'approval_policy = "on-request"',
    'profile = "writer"',
    '[profiles.writer]',
    '[sandbox_workspace_write]',
    'writable_roots = ["C:/x"]',
    '[windows]',
    'sandbox = "elevated"',
    'network_access = true',
    '[features]\nwindows_sandbox = true',
  ]) {
    const v = codexConfigVerdict(risky);
    assert.equal(v.ok, false, risky);
    assert.ok(!v.reason.includes(risky.split("\n").pop().slice(0, 12)), "reason must not quote the setting");
  }
  const marked = codexConfigVerdict('[windows]\nsandbox = "PARLEY-SECRET-MARK-42"\n');
  assert.equal(marked.ok, false);
  assert.ok(!/PARLEY-SECRET-MARK-42|windows\]|sandbox =/.test(marked.reason), marked.reason);
});

// Hardening P1: subscription-only billing.
test("P1: subscription mode strips every billing variable, case-insensitively", () => {
  const env = { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "a", anthropic_auth_token: "b", OPENAI_API_KEY: "c",
    CODEX_API_KEY: "d", CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_BASE_URL: "x", ANTHROPIC_BASE_URL: "y" };
  const out = subscriptionEnv(env);
  assert.deepEqual(Object.keys(out).sort(), ["HOME", "PATH"]);
  assert.equal(env.ANTHROPIC_API_KEY, "a"); // the parent's environment is untouched
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]) assert.ok(BILLING_ENV.includes(k));
});

test("P1: billing is subscription unless the room says exactly api", () => {
  assert.equal(billingModeOf({}), "subscription");
  assert.equal(billingModeOf(null), "subscription");
  assert.equal(billingModeOf({ billing: "API" }), "subscription");
  assert.equal(billingModeOf({ billing: "api" }), "api");
});

test("P1: only a claude.ai login passes the Claude check", () => {
  assert.equal(claudeAuthVerdict(0, JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })).ok, true);
  for (const [code, out] of [
    [0, JSON.stringify({ loggedIn: true, authMethod: "api_key" })],
    [0, JSON.stringify({ loggedIn: true })],
    [0, JSON.stringify({ loggedIn: false, authMethod: "claude.ai" })],
    [0, "not json"], [0, ""], [1, JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })],
  ]) assert.equal(claudeAuthVerdict(code, out).ok, false, out);
  assert.ok(!claudeAuthVerdict(0, JSON.stringify({ loggedIn: true, authMethod: "api_key", email: "me@x" })).reason.includes("me@x"));
});

test("P1: only the exact ChatGPT line passes the Codex check", () => {
  assert.equal(codexLoginVerdict(0, "Logged in using ChatGPT\n").ok, true);
  for (const [code, out] of [
    [0, "Logged in using an API key"], [0, "Not logged in"], [0, "Logged in using ChatGPT\nalso API key"],
    [0, "Not logged in using ChatGPT; logged in using an API key"], [0, ""], [1, "Logged in using ChatGPT"],
  ]) assert.equal(codexLoginVerdict(code, out).ok, false, out);
});

test("P1: every ANTHROPIC_*/OPENAI_*/CLAUDE_CODE_USE_* variable counts as a billing variable", () => {
  for (const k of ["ANTHROPIC_PROFILE", "anthropic_model", "OPENAI_ORG_ID", "CLAUDE_CODE_USE_VERTEX", "AWS_BEARER_TOKEN_BEDROCK", "CODEX_API_KEY"]) {
    assert.equal(isBillingVar(k), true, k);
  }
  for (const k of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "PATH", "HOME", "CLAUDECODE"]) assert.equal(isBillingVar(k), false, k);
  assert.deepEqual(Object.keys(subscriptionEnv({ ANTHROPIC_PROFILE: "p", CODEX_HOME: "/c" })), ["CODEX_HOME"]);
});

test("P1: subscription billing allows only Extra CLI args that cannot change sign-in or settings", () => {
  assert.equal(billingArgsConflict("claude", []), null);
  assert.equal(billingArgsConflict("claude", ["--permission-mode", "acceptEdits"]), null);
  assert.equal(billingArgsConflict("claude", ["--model=opus", "--add-dir", "/x"]), null);
  assert.equal(billingArgsConflict("codex", ["-m", "gpt-5"]), null);
  for (const [p, a] of [
    ["claude", ["--settings", "x.json"]], ["claude", ["--setting-sources", "project"]], ["claude", ["--mcp-config", "m.json"]],
    ["claude", ["stray"]], ["codex", ["-c", "model_provider=\"x\""]], ["codex", ["--config=model_provider=x"]],
    ["codex", ["--profile", "p"]], ["codex", ["--oss"]], ["codex", ["-p", "p"]],
  ]) assert.ok(billingArgsConflict(p, a), JSON.stringify([p, a]));
  assert.equal(billingArgsConflict("gemini", ["--anything"]), null);
});

test("P1: Claude settings layers that can change sign-in stop the seat", () => {
  assert.equal(claudeSettingsVerdict([]).ok, true);
  assert.equal(claudeSettingsVerdict([{ label: "user", text: null }]).ok, true);
  assert.equal(claudeSettingsVerdict([{ label: "user", text: '{"permissions":{"allow":["Read"]},"env":{"FOO":"1"}}' }]).ok, true);
  for (const text of ['{"apiKeyHelper":"x"}', '{"awsAuthRefresh":"x"}', '{"forceLoginMethod":"console"}',
    '{"env":{"ANTHROPIC_API_KEY":"MARK"}}', '{"env":{"openai_base_url":"MARK"}}', "{ not json", undefined,
    "null", "[]", '["MARK"]', '"MARK"', "42", "true"]) {
    const v = claudeSettingsVerdict([{ label: "project", text }]);
    assert.equal(v.ok, false, String(text));
    assert.ok(!/MARK|apiKey.*x/.test(v.reason.replace("apiKeyHelper", "")), v.reason);
  }
});

test("P1 r3: an unknown Claude sign-in method is reported in fixed words", () => {
  const v = claudeAuthVerdict(0, JSON.stringify({ loggedIn: true, authMethod: "MARK-method" }));
  assert.equal(v.ok, false);
  assert.ok(!/MARK/.test(v.reason), v.reason);
});

test("P1 r3: tomlKeyPaths reads the keys a Codex config sets", () => {
  const text = [
    "# comment model_provider = 'x'", 'model = "gpt-5"  # trailing',
    "[windows]", 'sandbox = "elevated"',
    '[projects."C:\\\\Users\\\\me\\\\work"]', 'trust_level = "trusted"',
    "[mcp_servers.docs]", 'command = "npx"', "args = [", '  "-y",  # comment', "  'pkg',", "]",
    'env = { TOKEN_NAME = "x", nested = { deep = 1 } }',
    'note = """multi', 'line profile"""', "n = 1_000", "a.b.c = true",
  ].join("\n");
  const got = tomlKeyPaths(text).map((p) => p.join("/"));
  for (const want of ["model", "windows/sandbox", "projects/C:\\Users\\me\\work/trust_level", "mcp_servers/docs/args",
    "mcp_servers/docs/env/TOKEN_NAME", "mcp_servers/docs/env/nested/deep", "mcp_servers/docs/note", "mcp_servers/docs/a/b/c"]) {
    assert.ok(got.includes(want), `${want} in ${JSON.stringify(got)}`);
  }
  assert.ok(!got.some((p) => /model_provider|profile/.test(p)), JSON.stringify(got));
  for (const bad of ["model = ", 'model = "x', "[x", "= 1", "a = b", "a = 1 2", "a = [1, 2", "a = {b = 1", 'a = """x']) {
    assert.throws(() => tomlKeyPaths(bad), TomlSyntaxError, JSON.stringify(bad));
  }
});

test("P1 r3: the Codex verdict goes by keys, not words, and refuses what it cannot parse", () => {
  const verdict = (text) => codexBillingConfigVerdict([{ label: "project", text }]);
  assert.equal(verdict('[notes]\ntext = "profile, base_url and model_provider are words here"\n').ok, true);
  assert.equal(verdict('model = "gpt-5"\n[sandbox_workspace_write]\nnetwork_access = false\n').ok, true);
  for (const text of ['tools = { model_provider = "MARK" }', '[a]\nb.profile = "MARK"', '"model_provider" = "MARK"',
    "[[profiles.MARK]]", 'x = { http_headers = { A = "MARK" } }', 'model = "MARK', "model = MARK"]) {
    const v = verdict(text);
    assert.equal(v.ok, false, text);
    assert.ok(!/MARK/.test(v.reason), v.reason);
  }
  assert.match(verdict('model = "x').reason, /could not be parsed/);
});

test("P1 r4: escaped key names are decoded exactly as TOML 1.0 defines them", () => {
  const verdict = (text) => codexBillingConfigVerdict([{ label: "project", text }]);
  assert.deepEqual(tomlKeyPaths('"na\\u006De" = 1'), [["name"]]);
  assert.deepEqual(tomlKeyPaths('"\\U0001F600" = 1'), [["\u{1F600}"]]);
  for (const text of ['"model\\u005fprovider" = "MARK"', '"\\u006Dodel_provider" = "MARK"', '"pro\\U00000066ile" = "MARK"',
    '[tools]\n"base\\u005Furl" = "MARK"', 'x = { "env\\u005fkey" = "MARK" }', 'Model_Provider = "MARK"']) {
    const v = verdict(text);
    assert.equal(v.ok, false, text);
    assert.ok(!/MARK/.test(v.reason), v.reason);
  }
});

test("P1 r4: invalid TOML is refused, valid TOML is not", () => {
  for (const bad of ["count = 01", "a = 1\na = 2", "[t]\n[t]", "a.b = 1\n[a.b]", "a = 1\na.b = 2", "a = {x = 1}\na.y = 2",
    "a = {x = 1, x = 2}", '[fruit]\napple.color = 1\n[fruit.apple]', 'x = "\\q"', 'x = "\\uD800"', '"a\\u0" = 1',
    "x = 1__0", "x = _1", "x = 1_", 'x = "\x01"', "a = 1\r b = 2", 'k = """never closed',
    "[a.b]\nx = 1\n[[a]]", "[a.b.c]\n[[a]]", "[a]\nb.c = 1\n[[a.b]]"]) {
    assert.throws(() => tomlKeyPaths(bad), TomlSyntaxError, JSON.stringify(bad));
    assert.equal(codexBillingConfigVerdict([{ label: "user", text: bad }]).ok, false, JSON.stringify(bad));
  }
  const valid = [
    "[fruit]", 'apple.color = "red"', "apple.taste.sweet = true", "[fruit.apple.texture]", "smooth = true",
    "[[mcp.list]]", "a = 1", "[[mcp.list]]", "a = 2", "[a.b.c]", "[a]",
    "f = 6.02e23", "h = 0xDEAD_beef", "z = 0", "neg = -0.5",
    's = """a \\"quoted\\" \\', '    end"""', 's2 = """x\\""""', "l = '''it's'''", 'e = "\\u00e9"',
    "arr = [ { k = 1 }, { k = 2 } ]",
  ].join("\n");
  assert.equal(codexBillingConfigVerdict([{ label: "user", text: valid }]).ok, true);
});

test("P1 r6: dates and times are refused as unsupported; integers must fit 64 bits", () => {
  for (const bad of ["x = 2026-02-30", "x = 2026-11-30", "x = 1979-05-27T07:32:00Z", "x = 1979-05-27 07:32:00",
    "x = 07:32:00", "x = [2026-01-01]", "x = { d = 2026-01-01 }", "x = 9223372036854775808",
    "x = -9223372036854775809", "x = 0x8000000000000000"]) {
    assert.throws(() => tomlKeyPaths(bad), TomlSyntaxError, bad);
    assert.equal(codexBillingConfigVerdict([{ label: "user", text: bad }]).ok, false, bad);
  }
  for (const okText of ["x = 9223372036854775807", "x = -9223372036854775808", "x = 0x7FFFFFFFFFFFFFFF", 'x = "2026-02-30"']) {
    assert.doesNotThrow(() => tomlKeyPaths(okText), okText);
  }
});

test("P1 r6: whatever Parley's TOML reader accepts, tomllib accepts with the same keys", (t) => {
  const python = findPython();
  if (!python) { t.skip("no Python 3.11+ with tomllib on PATH"); return; }
  for (const seed of [20261130, 7]) {
    const { problems, accepted, refused } = compareToml(python, tomlCorpus(4000, seed));
    assert.deepEqual(problems.slice(0, 3), [], `seed ${seed}: ${problems.length} mismatches`);
    assert.ok(accepted > 500 && refused > 500, `seed ${seed}: corpus too one-sided (${accepted}/${refused})`);
  }
});

test("P1: Codex config layers with a provider, profile or sign-in option stop the seat", () => {
  assert.equal(codexBillingConfigVerdict([{ label: "user", text: null }]).ok, true);
  assert.equal(codexBillingConfigVerdict([{ label: "user", text: 'model = "gpt-5"\n[windows]\nsandbox = "elevated"\n# model_provider = "x"\n' }]).ok, true);
  for (const text of ['model_provider = "MARK"', '[model_providers.MARK]', 'profile = "MARK"', '[profiles.MARK]',
    'forced_login_method = "api"', 'chatgpt_base_url = "MARK"', 'env_key = "MARK"', undefined]) {
    const v = codexBillingConfigVerdict([{ label: "project", text }]);
    assert.equal(v.ok, false, String(text));
    assert.ok(!/MARK/.test(v.reason), v.reason);
  }
});

test("P6 stage 1: kill results are read, not assumed", async () => {
  const { taskkillOutcome, posixKillOutcome, reapFailedText, REAP_DEADLINE_MS } = await import("../lib/reap.mjs");
  assert.equal(taskkillOutcome(0).result, "sent");
  assert.equal(taskkillOutcome(128).result, "gone");
  assert.equal(taskkillOutcome(1).result, "failed");
  assert.equal(taskkillOutcome(null).result, "failed");
  assert.equal(taskkillOutcome(0, new Error("ENOENT")).result, "failed");
  assert.equal(posixKillOutcome(null).result, "sent");
  assert.equal(posixKillOutcome(Object.assign(new Error("x"), { code: "ESRCH" })).result, "gone");
  assert.equal(posixKillOutcome(Object.assign(new Error("x"), { code: "EPERM" })).result, "failed");
  assert.ok(REAP_DEADLINE_MS >= 5000);
  const held = reapFailedText("alpha", { why: "stop", exited: true, kill: { result: "sent" } });
  assert.match(held, /^alpha was stopped, but Parley could not confirm the CLI exited and closed its output: the CLI exited, but something it started/);
  assert.match(reapFailedText("alpha", { why: "stop", exited: false, kill: null }), /\(the stop command had not finished\)/);
  assert.ok(!/restart/i.test(held), held);
  const refused = reapFailedText("alpha", { why: "timeout", exited: false, kill: taskkillOutcome(5) });
  assert.match(refused, /^alpha was timed out, .*the CLI did not exit \(taskkill exited with status 5\)/);
});

test("P7: a UTF-8 character split across chunks is decoded once, and the tail is flushed", async () => {
  const { utf8Collector } = await import("../lib/encoding.mjs");
  const text = "日本語🎌ｶﾅ";
  const bytes = Buffer.from(text, "utf8");
  for (let size = 1; size <= 4; size++) {
    const c = utf8Collector();
    let got = "";
    for (let i = 0; i < bytes.length; i += size) got += c.write(bytes.subarray(i, i + size));
    got += c.end();
    assert.equal(got, text, `chunk size ${size}`);
  }
  const c = utf8Collector();
  const partial = c.write(Buffer.from("終", "utf8").subarray(0, 2));
  assert.equal(partial, "");
  assert.equal(c.end(), "�"); // an incomplete tail is shown, never dropped silently
});

test("P7: PowerShell writes UTF-8 to a pipe after PS_UTF8_PREAMBLE (Windows only)", async (t) => {
  if (process.platform !== "win32") { t.skip("Windows PowerShell only"); return; }
  const { PS_UTF8_PREAMBLE } = await import("../lib/encoding.mjs");
  const { spawnSync } = await import("node:child_process");
  const script = PS_UTF8_PREAMBLE + "Write-Output ([string][char]0x65E5 + [char]0x672C + [char]0x8A9E + [char]0x30D5 + [char]0x30A9 + [char]0x30EB + [char]0x30C0)";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "buffer", windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(r.stdout.toString("utf8").trim(), "日本語フォルダ");
});

test("P6 r4: a stop command is tracked until it EXITS, even if killing it fails", async () => {
  const { runStopCommand } = await import("../lib/reap.mjs");
  const { EventEmitter } = await import("node:events");
  const fakeChild = () => Object.assign(new EventEmitter(), { killed: 0, kill() { this.killed++; return true; } });
  const state = (p) => Promise.race([p.then((o) => o), new Promise((r) => setTimeout(() => r("pending"), 30))]);

  // started, then a failed attempt to end it (Node 'error') -> still pending
  let tk = fakeChild();
  let p = runStopCommand(() => tk, { guardMs: 10 });
  tk.emit("spawn");
  await new Promise((r) => setTimeout(r, 20)); // guard fired: kill() asked
  assert.equal(tk.killed, 1);
  tk.emit("error", new Error("kill EPERM"));
  assert.equal(await state(p), "pending");
  tk.emit("exit", null);
  assert.equal((await p).result, "failed"); // overdue -> "did not finish", but only after exit

  // a normal run settles on exit with taskkill's status
  tk = fakeChild();
  p = runStopCommand(() => tk, { guardMs: 1000 });
  tk.emit("spawn");
  assert.equal(await state(p), "pending");
  tk.emit("exit", 0);
  assert.equal((await p).result, "sent");

  // never started: 'error' without 'spawn' settles as failed
  tk = fakeChild();
  p = runStopCommand(() => tk, { guardMs: 1000 });
  tk.emit("error", Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" }));
  const o = await p;
  assert.equal(o.result, "failed");
  assert.match(o.detail, /could not be run/);

  // spawn itself throwing
  assert.equal((await runStopCommand(() => { throw new Error("nope"); })).result, "failed");
});

// UI audit r3: renderMD from ui/app.js, run in Node, whose URL serializer keeps
// "|" in a path (as the URL standard and Firefox do; Chromium writes %7C).
async function loadRenderMD(patch = []) {
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const osm = await import("node:os");
  let s = fsm.readFileSync(new URL("../ui/app.js", import.meta.url), "utf8");
  for (const [find, replace] of patch) { assert.ok(s.includes(find), find); s = s.replace(find, replace); }
  const a = s.indexOf("const HL_LANGS"), b = s.indexOf('document.addEventListener("click"', a);
  assert.ok(a > 0 && b > a, "renderMD section found");
  const escSrc = /function esc\(s\) \{[\s\S]*?\n\}/.exec(s)[0];
  const file = pathm.join(fsm.mkdtempSync(pathm.join(osm.tmpdir(), "parley-md-")), "md.mjs");
  fsm.writeFileSync(file, escSrc + "\n" + s.slice(a, b) + "\nexport { renderMD };\n");
  return (await import(pathToFileURL(file).href)).renderMD;
}

test("UI audit r3: a '|' in a table cell's link never cuts through the href", async () => {
  const renderMD = await loadRenderMD();
  const table = ["| [h](https://example.invalid/h) | x |", "|---|---|",
    "| [p](https://example.invalid/a|b) | y |", "| [d](https://example.invalid/pi\\|pe) | `c|d` |"].join("\n");
  const html = renderMD(table);
  assert.ok(!/href="[^"]*<\/?t[dh]/.test(html), html);
  assert.equal((html.match(/<tr>/g) || []).length, 3, html);
  assert.ok(html.includes('<a href="https://example.invalid/pi|pe" target="_blank" rel="noopener">d</a>'), html);
  assert.ok(!html.includes(">p</a>"), html); // [p](…a|b) is split by the cell boundary, never a link
  assert.ok(html.includes("<code>c|d</code>"), html);
  // The r2 order (inline HTML first, then split) does cut the href in Node:
  const r2 = await loadRenderMD([
    ["const header = splitTableRow(line);", "const header = splitTableRow(inline(line));"],
    ["const cells = splitTableRow(lines[next]);", "const cells = splitTableRow(inline(lines[next]));"]]);
  assert.match(r2(table), /href="https:\/\/example\.invalid\/a<\/td>/);
});

test("UI audit r2/r3: link targets are parsed URLs; placeholders never expand inside them", async () => {
  const renderMD = await loadRenderMD();
  assert.equal(renderMD("[js](javascript:alert(1))"), "<p>[js](javascript:alert(1))</p>");
  assert.ok(renderMD('[q](https://example.invalid/a"onmouseover="x)').includes('href="https://example.invalid/a%22onmouseover=%22x"'));
  const html = renderMD("```\n\"><b>x</b>\n```\n[s](https://example.invalid/0)");
  assert.ok(html.includes('href="https://example.invalid/%EF%BF%BD0%EF%BF%BD"'), html);
  assert.ok(!/href="[^"]*<div/.test(html), html);
});
