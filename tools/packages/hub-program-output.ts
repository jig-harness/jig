import { HubFixtureError } from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";

// A busy machine can see a child's exit seconds after its stdout pipe closes.
// Wait long enough to report that exit, while still calling a child that keeps
// running after closing stdout "still running".
const EXIT_GRACE_MS = 5_000;

type ObservedChild = Pick<
  Bun.Subprocess,
  "exited" | "exitCode" | "signalCode" | "kill"
>;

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

/** Wait for a readiness line and keep the state from before fixture cleanup. */
export async function waitForProgramOutput(
  child: ObservedChild,
  output: Promise<string | undefined>,
  errors: Promise<string>,
  label: string,
  timeoutMs?: number,
): Promise<string> {
  const ready = output.then((line) => line || null);
  const line =
    timeoutMs === undefined ? await ready : await within(ready, timeoutMs);
  if (line) return line;
  // The stdout pipe can close before Bun reports the child's exit, or while
  // the child keeps running.
  if (line === null) await within(child.exited, EXIT_GRACE_MS);

  const { running, state } = childState(child);
  if (running) child.kill("SIGKILL");
  await child.exited;
  const reason = line === null ? "stdout closed" : "deadline expired";
  const stderr = (await errors).trimEnd();
  throw new HubFixtureError(
    `${label}: ${reason} (${state})\nstderr: ${stderr || "(empty)"}`,
  );
}

/** Wait for a stopped program to exit; on a hang, kill it and report stderr. */
export async function waitForProgramExit(
  child: ObservedChild,
  errors: Promise<string>,
  label: string,
  timeoutMs: number,
): Promise<number> {
  const exitCode = await within(child.exited, timeoutMs);
  if (exitCode !== undefined) return exitCode;
  const { running, state } = childState(child);
  if (running) child.kill("SIGKILL");
  await child.exited;
  const stderr = (await errors).trimEnd();
  throw new HubFixtureError(
    `${label} (${state})\nstderr: ${stderr || "(empty)"}`,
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
