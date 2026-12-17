// Scope: saying how a child process ended. A timeout or a signal leaves no
// exit code, and reporting it as "exited null" (or a made-up number) hides
// the cause, so every spawn in the package checks names it. Pure.

/** The parts of a finished child process the description reads. */
export interface Finished {
  exitCode: number | null;
  signalCode?: string | number | null | undefined;
  exitedDueToTimeout?: boolean | undefined;
}

/** What went wrong with the process, or undefined when it exited 0. */
export function exitProblem(
  what: string,
  done: Finished,
  timeoutMs?: number,
): string | undefined {
  if (done.exitedDueToTimeout)
    return `${what} did not finish within ${timeoutMs === undefined ? "its time limit" : `${timeoutMs} ms`} and was killed`;
  if (done.exitCode === null)
    return `${what} was ended by ${done.signalCode ?? "a signal"}`;
  if (done.exitCode !== 0) return `${what} exited ${done.exitCode}`;
  return undefined;
}
