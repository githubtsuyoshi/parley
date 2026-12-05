// Hardening P6 stage 1: what happened when Parley asked a CLI to stop.
//
// Asking is not the same as confirming. Parley now keeps three states apart:
//   - stop requested: the kill was sent (or could not be sent);
//   - exit confirmed: the process AND everything holding its output pipes
//     have gone (Node's 'close' event);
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

// process.kill() error -> outcome. ESRCH = already gone; anything else (EPERM
// ...) = failed. No error = signal delivered.
export function posixKillOutcome(error) {
  if (!error) return { result: "sent", detail: "SIGKILL sent" };
  if (error.code === "ESRCH") return { result: "gone", detail: "the process had already exited" };
  return { result: "failed", detail: `the kill was refused (${String(error.code || "error")})` };
}

// Fixed-wording notice for a seat whose process could not be confirmed gone.
export function reapFailedText(seat, { why, exited, kill }) {
  const what = exited
    ? "its process exited, but something it started is still holding its output open"
    : "its process did not exit";
  const killNote = kill && kill.result === "failed" ? ` (${kill.detail})` : "";
  return `${seat} was ${why === "timeout" ? "timed out" : "stopped"}, but Parley could not confirm it ended: ` +
    `${what}${killNote}. Parley released the seat but will not start ${seat} again until that ` +
    `process is gone — end it in Task Manager (or restart Parley) if it does not finish on its own.`;
}
