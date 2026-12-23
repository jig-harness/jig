import { HubFixtureError } from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";

/** Wait for a readiness line and keep the state from before fixture cleanup. */
export async function waitForProgramOutput(
  child: Pick<Bun.Subprocess, "exited" | "exitCode" | "signalCode" | "kill">,
  output: Promise<string | undefined>,
  errors: Promise<string>,
  label: string,
  timeoutMs?: number,
): Promise<string> {
  const ready = output.then(async (line) => {
    if (line) return line;
    // The stdout pipe can close before Bun reports the child's exit.
    await child.exited;
    return null;
  });
  const line =
    timeoutMs === undefined ? await ready : await within(ready, timeoutMs);
  if (line) return line;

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
