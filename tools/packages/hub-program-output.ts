import { HubFixtureError } from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";

// A busy machine can see a child's exit seconds after its stdout pipe closes.
// Wait long enough to report that exit, while still calling a child that keeps
// running after closing stdout "still running".
const EXIT_GRACE_MS = 5_000;

/** Wait for a readiness line and keep the state from before fixture cleanup. */
export async function waitForProgramOutput(
  child: Pick<Bun.Subprocess, "exited" | "exitCode" | "signalCode" | "kill">,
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

  const { exitCode, signalCode } = child;
  const running = exitCode === null && signalCode === null;
  const state = running
    ? "still running"
    : signalCode === null
      ? `exit ${exitCode}`
      : `signal ${signalCode}`;
  if (running) child.kill("SIGKILL");
  await child.exited;
  const reason = line === null ? "stdout closed" : "deadline expired";
  const stderr = (await errors).trimEnd();
  throw new HubFixtureError(
    `${label}: ${reason} (${state})\nstderr: ${stderr || "(empty)"}`,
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
