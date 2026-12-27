import { HubFixtureError } from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";

// A busy machine can see a child's exit seconds after its stdout pipe closes.
// Wait long enough to report that exit, while still calling a child that keeps
// running after closing stdout "still running".
const EXIT_GRACE_MS = 5_000;

// After SIGKILL, a wedged exit or a stderr pipe inherited by another process
// must not hold the fixture open forever.
const KILL_CLEANUP_MS = 5_000;

type ObservedChild = Pick<
  Bun.Subprocess,
  "exited" | "exitCode" | "signalCode" | "kill"
>;

interface ProgramStderr {
  readonly text: Promise<string>;
  soFar(): string;
  cancel(): Promise<void>;
}

type ProgramErrors = ProgramStderr | Promise<string>;

interface ProgramCleanupResult {
  readonly exited: boolean;
  readonly stderr: string;
  readonly stderrClosed: boolean;
}

/** Drain stderr incrementally so partial output is available if EOF never arrives. */
export function collectProgramStderr(
  stream: ReadableStream<Uint8Array>,
): ProgramStderr {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let chunks = "";
  let settled = false;
  let cancelled = false;
  const text = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks += decoder.decode(value, { stream: true });
      }
      chunks += decoder.decode();
    } finally {
      settled = true;
      reader.releaseLock();
    }
    return chunks;
  })();
  return {
    text,
    soFar: () => chunks,
    async cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      await reader.cancel();
    },
  };
}

function childState(child: Pick<ObservedChild, "exitCode" | "signalCode">) {
  const { exitCode, signalCode } = child;
  const running = exitCode === null && signalCode === null;
  const state = running
    ? "still running"
    : signalCode === null
      ? `exit ${exitCode}`
      : `signal ${signalCode}`;
  return { running, state };
}

/**
 * Send SIGKILL if the child is still running, then wait up to `cleanupMs` for
 * both its exit and its stderr to close. If stderr stays open (for example,
 * inherited by another process), stop waiting and return what was read so far.
 */
export async function killProgram(
  child: ObservedChild,
  errors: ProgramErrors,
  cleanupMs = KILL_CLEANUP_MS,
): Promise<ProgramCleanupResult> {
  if (childState(child).running) child.kill("SIGKILL");
  const isCollector = "text" in errors;
  const errorsText = isCollector ? errors.text : errors;
  const [exitCode, rawStderr] = await Promise.all([
    within(child.exited, cleanupMs),
    within(errorsText, cleanupMs),
  ]);
  const exited = exitCode !== undefined;
  if (rawStderr !== undefined) {
    return { exited, stderr: rawStderr, stderrClosed: true };
  }
  if (isCollector) {
    await within(errors.cancel(), cleanupMs);
    return { exited, stderr: errors.soFar(), stderrClosed: false };
  }
  return { exited, stderr: "", stderrClosed: false };
}

function formatCleanupStderr(
  { exited, stderr, stderrClosed }: ProgramCleanupResult,
  cleanupMs: number,
): string {
  const body = stderr.trimEnd() || "(empty)";
  const notes: string[] = [];
  if (!exited) notes.push(`exit did not settle within ${cleanupMs}ms`);
  if (!stderrClosed) notes.push(`stderr stayed open after ${cleanupMs}ms`);
  return notes.length === 0
    ? `stderr: ${body}`
    : `stderr: ${body}\n(${notes.join("; ")})`;
}

/** Wait for a readiness line and keep the state from before fixture cleanup. */
export async function waitForProgramOutput(
  child: ObservedChild,
  output: Promise<string | undefined>,
  errors: ProgramErrors,
  label: string,
  timeoutMs?: number,
  cleanupMs = KILL_CLEANUP_MS,
): Promise<string> {
  const ready = output.then((line) => line || null);
  const line =
    timeoutMs === undefined ? await ready : await within(ready, timeoutMs);
  if (line) return line;
  // The stdout pipe can close before Bun reports the child's exit, or while
  // the child keeps running.
  if (line === null) await within(child.exited, EXIT_GRACE_MS);

  const { state } = childState(child);
  const cleanup = await killProgram(child, errors, cleanupMs);
  const reason = line === null ? "stdout closed" : "deadline expired";
  throw new HubFixtureError(
    `${label}: ${reason} (${state})\n${formatCleanupStderr(cleanup, cleanupMs)}`,
  );
}

/** Wait for a stopped program to exit; on a hang, kill it and report stderr. */
export async function waitForProgramExit(
  child: ObservedChild,
  errors: ProgramErrors,
  label: string,
  timeoutMs: number,
  cleanupMs = KILL_CLEANUP_MS,
): Promise<number> {
  const exitCode = await within(child.exited, timeoutMs);
  if (exitCode !== undefined) return exitCode;
  const { state } = childState(child);
  const cleanup = await killProgram(child, errors, cleanupMs);
  throw new HubFixtureError(
    `${label} (${state})\n${formatCleanupStderr(cleanup, cleanupMs)}`,
  );
}

/** Wait for a whole readiness line. A crash can close the pipe mid-line. */
export async function readProgramLine(output: ReadableStream<Uint8Array>) {
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  } finally {
    reader.releaseLock();
  }
}
