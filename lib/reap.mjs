// Hardening P6 stage 1: what happened when Parley asked a CLI to stop.
//
// Asking is not the same as confirming. Parley now keeps three states apart:
//   - stop requested: the kill was sent (or could not be sent);
//   - exit confirmed: the CLI exited AND its output pipes closed (Node's
//     'close' event). A descendant that closed its pipes and kept running
//     is NOT seen -- that needs stage 2 (Job Object);
//   - reap failed:    the deadline passed without that confirmation. The
//     seat is released so Parley never waits forever, but it will not start
//     a new turn while the old process may still be running.
//
// Stage 1 does not make Windows kill every descendant (that is stage 2, a
// Job Object). It makes Parley notice and say so instead of hanging.

// Production deadline between the kill and "reap failed". Tests shorten it
// through the test hook only (test/test-hooks.mjs).
export const REAP_DEADLINE_MS = 10000;

// `taskkill /pid N /T /F` exit status -> outcome. 0 = killed; 128 = no such
// process (already gone); anything else, or no status at all, = failed.
export function taskkillOutcome(status, error) {
  if (error) return { result: "failed", detail: "taskkill could not be run" };
  if (status === 0) return { result: "sent", detail: "taskkill succeeded" };
  if (status === 128) return { result: "gone", detail: "the process had already exited" };
  if (status === null || status === undefined) return { result: "failed", detail: "taskkill did not finish" };
  return { result: "failed", detail: `taskkill exited with status ${Number(status)}` };
}

// Run a stop command (taskkill) and settle only when it has EXITED -- or when
// it never started (P6 r4). Node emits 'error' both when a process cannot be
// spawned and when an attempt to kill it fails; only the first may settle.
// An overrunning command is asked to end after guardMs, and is still tracked
// until its own exit event. `spawnFn` returns a ChildProcess (injectable for
// tests).
export function runStopCommand(spawnFn, { guardMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let tk, started = false, overdue = false, settled = false, startError = null;
    const settle = (o) => { if (!settled) { settled = true; clearTimeout(guard); resolve(o); } };
    try { tk = spawnFn(); } catch (e) { return resolve(taskkillOutcome(null, e)); }
    const guard = setTimeout(() => {
      overdue = true;
      try { tk.kill(); } catch { /* reported through 'error' if at all */ }
    }, guardMs);
    tk.on("spawn", () => { started = true; });
    tk.on("error", (e) => {
      if (started) return; // a failed kill of a running command: keep waiting for 'exit'
      startError = e;
      // Never started: no 'exit' will come. (Node may still emit 'close'.)
      setImmediate(() => { if (!started) settle(taskkillOutcome(null, startError)); });
    });
    tk.on("exit", (code) => settle(overdue ? taskkillOutcome(null) : taskkillOutcome(code)));
  });
}

// process.kill() error -> outcome. ESRCH = already gone; anything else (EPERM
// ...) = failed. No error = signal delivered.
export function posixKillOutcome(error) {
  if (!error) return { result: "sent", detail: "SIGKILL sent" };
  if (error.code === "ESRCH") return { result: "gone", detail: "the process had already exited" };
  return { result: "failed", detail: `the kill was refused (${String(error.code || "error")})` };
}

// Fixed-wording notice for a seat whose CLI could not be confirmed gone. What
// Parley can confirm is Node's 'close': the CLI exited and its output pipes
// closed. A descendant that closed its pipes and kept running is invisible.
export function reapFailedText(seat, { why, exited, kill }) {
  const what = exited
    ? "the CLI exited, but something it started is still holding its output open"
    : "the CLI did not exit";
  const killNote = !kill ? " (the stop command had not finished)"
    : kill.result === "failed" ? ` (${kill.detail})` : "";
  return `${seat} was ${why === "timeout" ? "timed out" : "stopped"}, but Parley could not confirm the CLI exited ` +
    `and closed its output: ${what}${killNote}. Parley released the seat but will not start ${seat}, switch a Work ` +
    `room to Talk, or move or delete the room until that is confirmed — end it in Task Manager if it does not ` +
    `finish on its own.`;
}
