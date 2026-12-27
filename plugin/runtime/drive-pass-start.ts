#!/usr/bin/env bun
/**
 * Starts the turn-budget guard as `hooks/hooks.json` runs it, before every
 * tool call. It loads that one guard by a fixed path. The registered command
 * also passes the guard's path, which is not read here: it names the hook for
 * whoever reads the registration, the Hub parity record included.
 *
 * The problem. Inside a drive pass the guard also refuses the calls a pass
 * may not make, and the runtime runs the call on every exit status but 2. A
 * guard that does not load, crashes, is killed or runs into the hook's time
 * limit would let the call run unchecked, and it can report none of these
 * itself: a failed static import ends the process before the first line of the
 * importing file runs, and a blocked read of standard input stops its timers.
 *
 * So inside a drive pass this file runs itself once more as a child, which
 * loads the guard, and waits for it for a limited time. Only an answer the
 * guard returned counts, passed on as a status nothing else ends with; every
 * other end exits 2 with one line. The guard's own 1 (a budget it cannot
 * check, after it allowed the call) stays a report. Outside a drive pass there
 * is no child and nothing is caught: a guard that fails ends the process
 * with 1.
 *
 * It imports no other file, so nothing can fail before the refusal is set up.
 * Codex starts the guard through `hooks/codex-shim.ts` instead.
 */
/**
 * The variable a drive pass sets to "1", as `turn-budget-guard.ts` names it.
 * Repeated here because this file imports no other file; a test pins the two
 * equal.
 */
export const PASS_GUARD_ENV = "JIG_DRIVE_PASS_GUARD";

/**
 * How long the guard may take inside a drive pass. The runtime stops the hook
 * at the `timeout` in `hooks.json` and then runs the call, so this is about
 * half of it; a test pins that.
 */
export const ANSWER_LIMIT_MS = 7_000;

/** The argument that marks the child. */
const CHILD = "--answer";

/** The child's status for the guard's answer 0; 1 and 2 follow it. */
const ANSWERED = 80;

/** The child's status when it has already given the reason. */
const EXPLAINED = 90;

/** Refuse the call with one line; the status holds when it cannot be written. */
function refuse(cause: unknown, status: number): void {
  process.exitCode = status;
  try {
    const message = String(cause instanceof Error ? cause.message : cause);
    console.error(
      `drive pass guard: refusing this tool call, because the guard could not check it (${message.replace(/[\s\p{Cc}]+/gu, " ")})`,
    );
  } catch {
    // The reason cannot be written; the status alone refuses the call.
  }
}

/** The child: the guard's returned answer, or the reason there is none. */
async function answer(): Promise<void> {
  let failed = false;
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    refuse(error, EXPLAINED);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  try {
    const { runGuard } = await import("../hooks/turn-budget-guard.ts");
    const status: unknown = await runGuard();
    if (status !== 0 && status !== 1 && status !== 2)
      fail(`it returned ${String(status)}, which is no answer`);
    else if (!failed) process.exitCode = ANSWERED + status;
  } catch (error) {
    fail(error);
  }
}

/** Run the guard in a child and exit with its answer, or refuse the call. */
function supervise(): void {
  process.exitCode = 2;
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path, CHILD], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      timeout: ANSWER_LIMIT_MS,
      killSignal: "SIGKILL",
    });
    const status = child.exitCode;
    if (child.exitedDueToTimeout)
      refuse(`it gave no answer within ${ANSWER_LIMIT_MS / 1000} s`, 2);
    else if (status === null) refuse(`${child.signalCode} ended it`, 2);
    else if (status >= ANSWERED && status <= ANSWERED + 2)
      process.exitCode = status - ANSWERED;
    else if (status !== EXPLAINED)
      refuse(`it ended with status ${status} and no answer`, 2);
  } catch (error) {
    refuse(error, 2);
  }
}

if (import.meta.main) {
  if (process.env[PASS_GUARD_ENV] !== "1") {
    const { runGuard } = await import("../hooks/turn-budget-guard.ts");
    process.exitCode = await runGuard();
  } else if (process.argv[2] === CHILD) {
    // Not awaited: Bun would print a warning of its own about a guard that
    // never settles, beside the one reason.
    void answer();
  } else supervise();
}
