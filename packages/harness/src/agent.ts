// Scope: one agent program, started by absolute path without a shell in a
// process group of its own, and ended with that group; on Linux also with
// every process that left the group and still carries the attempt's mark
// (marked.ts). Its output is kept for the token counts it reports and never
// reaches the harness's standard output; its standard error is passed on.
import childProcess, { type ChildProcess } from "node:child_process";
import { endMarked, killMarked, newMark } from "./marked.ts";
import { errorName } from "./refusal.ts";
import { now, within } from "./time.ts";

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
  readonly cleanupConfirmed?: boolean;
}

export interface Agent {
  readonly ended: Promise<AgentEnd>;
  /** Ends the group within the shared cleanup deadline and reports confirmation. */
  stop(graceMs: number, cleanupDeadlineAtMs: number): Promise<boolean>;
}

/** The end of the program's output that is kept. */
const KEPT_BYTES = 4 << 20;
/** How long a killed agent's pipes may take to close, and its marked processes to go. */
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

/** How the program itself ended, or why it never started. */
const ownEnd = (child: ChildProcess): Promise<Omit<AgentEnd, "stdout">> =>
  new Promise((resolve) => {
    child.once("error", (error) =>
      resolve({ code: null, signal: null, failure: errorName(error) }),
    );
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

export function startAgent(launch: AgentLaunch): Agent {
  const mark = newMark();
  const child = childProcess.spawn(launch.program, [...launch.args], {
    cwd: launch.cwd,
    env: { ...launch.env, ...mark },
    shell: false,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // However the harness ends, by a defect of its own included, what it started ends with it.
  const atExit = (): void => {
    signalGroup(child, "SIGKILL");
    killMarked(mark);
  };
  process.on(ENDING, atExit);
  const stdout = tail(child.stdout);
  child.stderr.pipe(process.stderr, { end: false });
  // A program that ends without reading its input closes the pipe first.
  child.stdin.on("error", (error) =>
    process.stderr.write(
      `jig: the agent's input closed (${errorName(error)})\n`,
    ),
  );
  child.stdin.end(launch.input);
  const own = ownEnd(child);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  let cleanupDeadline = Number.POSITIVE_INFINITY;
  /** Ends what the program left behind, which may not go on writing. */
  const afterOwnEnd = async (): Promise<AgentEnd> => {
    const end = await own;
    signalGroup(child, "SIGKILL");
    const until = Math.min(now() + CLOSING_MS, cleanupDeadline);
    const cleanupConfirmed = await endMarked(mark, until);
    if (cleanupConfirmed) process.off(ENDING, atExit);
    if (child.pid !== undefined)
      await within(Math.min(until, cleanupDeadline) - now(), closed, undefined);
    // A process that could not be ended may still hold a pipe; nobody reads it any more.
    for (const pipe of child.stdio) pipe?.destroy();
    return { ...end, stdout: stdout(), cleanupConfirmed };
  };
  // A throw in there rejects `ended`, so whoever waits for the agent meets it.
  const ended = afterOwnEnd();
  return {
    ended,
    stop: async (graceMs, until) => {
      cleanupDeadline = Math.min(cleanupDeadline, until);
      if (signalGroup(child, "SIGTERM")) {
        const graceful = await within(
          Math.min(graceMs, cleanupDeadline - now()),
          ended,
          undefined,
        );
        if (graceful !== undefined) return graceful.cleanupConfirmed === true;
        signalGroup(child, "SIGKILL");
      }
      const result = await within(cleanupDeadline - now(), ended, undefined);
      if (result !== undefined) return result.cleanupConfirmed === true;
      for (const pipe of child.stdio) pipe?.destroy();
      child.unref();
      return false;
    },
  };
}
