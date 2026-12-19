// Scope: one agent program, started by absolute path without a shell in a
// process group of its own, and ended with everything it started. Its output
// is kept for the token counts it reports and never reaches the harness's
// standard output; its standard error is passed on.
import childProcess, { type ChildProcess } from "node:child_process";
import { errorName } from "./refusal.ts";
import { within } from "./time.ts";

export interface AgentLaunch {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** What the program reads on standard input. */
  readonly input: string;
}

export interface AgentEnd {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  /** Why the program could not be started. */
  readonly failure?: string;
}

export interface Agent {
  readonly ended: Promise<AgentEnd>;
  /** Asks the group to end, and kills what is left of it after `graceMs`. */
  stop(graceMs: number): Promise<void>;
}

/** The end of the program's output that is kept. */
const KEPT_BYTES = 4 << 20;
/** How long a killed group's pipes may take to close. */
const CLOSING_MS = 2_000;

/** The harness's own end; this module is the one place that acts on it. */
const ENDING = "exit";

/** Signals the program's whole group; false when none of it is left. */
function signalGroup(
  child: ChildProcess,
  signal: "SIGTERM" | "SIGKILL",
): boolean {
  if (child.pid === undefined) return false;
  if (process.platform === "win32") return child.kill(signal);
  try {
    return process.kill(-child.pid, signal);
  } catch (error) {
    if (errorName(error) === "ESRCH") return false;
    throw error;
  }
}

/** The last `KEPT_BYTES` of a stream, as text. */
function tail(stream: NodeJS.ReadableStream): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size - (chunks[0]?.length ?? size) > KEPT_BYTES)
      size -= chunks.shift()?.length ?? 0;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

export function startAgent(launch: AgentLaunch): Agent {
  const child = childProcess.spawn(launch.program, [...launch.args], {
    cwd: launch.cwd,
    env: { ...launch.env },
    shell: false,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // However the harness ends, by a defect of its own included, the group ends with it.
  const atExit = (): void => void signalGroup(child, "SIGKILL");
  process.on(ENDING, atExit);
  const stdout = tail(child.stdout);
  child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  // A program that ends without reading its input closes the pipe first.
  child.stdin.on("error", (error) =>
    process.stderr.write(
      `jig: the agent's input closed (${errorName(error)})\n`,
    ),
  );
  child.stdin.end(launch.input);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  const ended = new Promise<AgentEnd>((resolve) => {
    child.once("error", (error) =>
      resolve({
        code: null,
        signal: null,
        stdout: "",
        failure: errorName(error),
      }),
    );
    child.once("exit", async (code, signal) => {
      // Nothing the program left behind may go on writing.
      signalGroup(child, "SIGKILL");
      process.off(ENDING, atExit);
      await within(CLOSING_MS, closed, undefined);
      resolve({ code, signal, stdout: stdout() });
    });
  });
  return {
    ended,
    stop: async (graceMs) => {
      if (!signalGroup(child, "SIGTERM")) return;
      if ((await within(graceMs, ended, "late")) === "late")
        signalGroup(child, "SIGKILL");
      await within(CLOSING_MS, ended, undefined);
    },
  };
}
