// Scope: one agent program, started by absolute path without a shell in a
// process group of its own, and ended with that group; on Linux also with
// every process that left the group and still carries the attempt's mark
// (marked.ts). Its output is kept for the token counts it reports and never
// reaches the harness's standard output; its standard error is passed on.
import childProcess, { type ChildProcess } from "node:child_process";
import { endMarked, killMarked, type Mark } from "./marked.ts";
import { errorName } from "./refusal.ts";
import { now, within } from "./time.ts";

export interface AgentLaunch {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Carried by everything the program starts, so that it can be found again. */
  readonly mark: Mark;
  /** On a managed Linux host, the launch gate moves itself here before exec. */
  readonly controlGroup?: string | undefined;
  /** Receives the process-group leader before the configured program may run. */
  readonly started?: (
    pid: number,
  ) => boolean | undefined | Promise<boolean | undefined>;
  /** What the program reads on standard input. */
  readonly input: string;
  /** Optional stderr line redactor applied before forwarding to `process.stderr` or keeping `stderr`. */
  readonly redactStderr?: ((text: string) => string) | undefined;
  /** Optional pattern latched across the entire stderr stream so early hits survive tail truncation. */
  readonly stderrWatch?: RegExp | undefined;
  /** Optional observer for every stdout chunk before the bounded tail discards early bytes. */
  readonly onStdoutChunk?: ((chunk: Buffer) => void) | undefined;
}

export interface AgentEnd {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr?: string;
  /** First scrubbed stderr line matching `stderrWatch`, latched before tail truncation. */
  readonly stderrWatchHit?: string | undefined;
  /** Why the program could not be started. */
  readonly failure?: string;
  readonly cleanupConfirmed?: boolean;
}

export interface Agent {
  /** The program's process, which leads its group; undefined when it never started. */
  readonly pid: number | undefined;
  /** Whether the program ended and nothing it started is left. */
  readonly isCleared: () => boolean;
  readonly ended: Promise<AgentEnd>;
  /** Ends the group within the shared cleanup deadline and reports confirmation. */
  stop(graceMs: number, cleanupDeadlineAtMs: number): Promise<boolean>;
}

/** The end of the program's output that is kept. */
const KEPT_BYTES = 4 << 20;
/** Bounded stderr tail kept for failure/permission classification. */
const KEPT_STDERR_BYTES = 64 << 10;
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

/** The last `limit` bytes of a stream, as text. */
function tail(stream: NodeJS.ReadableStream, limit = KEPT_BYTES): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size - (chunks[0]?.length ?? size) > limit)
      size -= chunks.shift()?.length ?? 0;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

const OVERLONG_OVERLAP_CHARS = 4_096;

/** Extract a 320-char match-centered excerpt when `watchPattern` hits `safe`. */
function matchExcerpt(safe: string, watchPattern: RegExp): string | undefined {
  const matched = watchPattern.exec(safe);
  if (matched === null) return undefined;
  const start = Math.max(0, matched.index - 80);
  return safe
    .slice(start, start + 320)
    .replace(/\s+/g, " ")
    .trim();
}

/** Find a safe whitespace boundary before the overlap tail that does not split `Bearer <token>` or `key = <token>`. */
function findSafeFlushSplit(text: string): number {
  const target = text.length - OVERLONG_OVERLAP_CHARS;
  const floor = Math.max(1, target - OVERLONG_OVERLAP_CHARS);
  for (let i = target; i >= floor; i -= 1) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t" && ch !== "\r") continue;
    const before = text.slice(Math.max(0, i - 16), i);
    if (/(?:Bearer|=|:)\s*$/i.test(before)) continue;
    return i + 1;
  }
  return -1;
}

/** Forward child stderr with optional line-buffered redaction and incremental pattern latching. */
function collectStderr(
  stream: NodeJS.ReadableStream,
  redact: ((text: string) => string) | undefined,
  watchPattern: RegExp | undefined,
): () => { readonly text: string; readonly watchHit: string | undefined } {
  if (redact === undefined && watchPattern === undefined) {
    const readTail = tail(stream, KEPT_STDERR_BYTES);
    stream.pipe(process.stderr, { end: false });
    return () => ({ text: readTail(), watchHit: undefined });
  }
  const scrub = redact ?? ((text: string) => text);
  let kept = "";
  let pending = "";
  let watchHit: string | undefined;
  const record = (safe: string): void => {
    if (safe === "") return;
    process.stderr.write(safe);
    if (watchPattern !== undefined && watchHit === undefined)
      watchHit = matchExcerpt(safe, watchPattern);
    kept = (kept + safe).slice(-KEPT_STDERR_BYTES);
  };
  const emit = (segment: string): void => {
    if (segment === "") return;
    record(scrub(segment));
  };
  stream.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) emit(`${line}\n`);
    if (pending.length > KEPT_STDERR_BYTES) {
      const split = findSafeFlushSplit(pending);
      if (split > 0) {
        emit(pending.slice(0, split));
        pending = pending.slice(split);
      } else {
        const safe = scrub(pending);
        if (watchPattern !== undefined && watchHit === undefined)
          watchHit = matchExcerpt(safe, watchPattern);
        const cut = Math.max(0, safe.length - OVERLONG_OVERLAP_CHARS);
        record(safe.slice(0, cut));
        pending = safe.slice(cut);
      }
    }
  });
  stream.on("end", () => {
    emit(pending);
    pending = "";
  });
  return () => {
    emit(pending);
    pending = "";
    return { text: kept, watchHit };
  };
}
/** How the program itself ended, or why it never started. */
const ownEnd = (child: ChildProcess): Promise<Omit<AgentEnd, "stdout">> =>
  new Promise((resolve) => {
    child.once("error", (error) =>
      resolve({ code: null, signal: null, failure: errorName(error) }),
    );
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

const LAUNCH_GATE = `
read -r release <&3 && [ "$release" = release ] || exit 125
[ -z "$1" ] || echo $$ > "$1/cgroup.procs" || exit 125
shift
exec "$@"
`;

export function startAgent(launch: AgentLaunch): Agent {
  const { mark, started } = launch;
  // The guard must know this process group before the configured program can
  // start: a killed harness can otherwise leave an unmarked child behind.
  const gate = process.platform === "linux";
  const child = childProcess.spawn(
    gate ? "/bin/sh" : launch.program,
    gate
      ? [
          "-c",
          LAUNCH_GATE,
          "jig-agent-gate",
          launch.controlGroup ?? "",
          launch.program,
          ...launch.args,
        ]
      : [...launch.args],
    {
      cwd: launch.cwd,
      env: { ...launch.env, ...mark },
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: gate ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    },
  );
  const registered = Promise.resolve(
    child.pid === undefined ? true : started?.(child.pid),
  ).then(
    (result) => result !== false,
    () => false,
  );
  // The pipe is a launch latch, not input to the configured program. An
  // explicit token releases the shell only after the guard has the group's
  // identity; EOF instead leaves the configured program unstarted.
  const gatePipe = child.stdio[3];
  if (gatePipe !== undefined && gatePipe !== null && "end" in gatePipe)
    void registered.then((ready) =>
      gatePipe.end(ready ? "release\n" : undefined),
    );
  // However the harness ends, by a defect of its own included, what it started ends with it.
  const atExit = (): void => {
    signalGroup(child, "SIGKILL");
    killMarked(mark);
  };
  process.on(ENDING, atExit);
  if (launch.onStdoutChunk !== undefined)
    child.stdout.on("data", launch.onStdoutChunk);
  const stdout = tail(child.stdout);
  const stderr = collectStderr(
    child.stderr,
    launch.redactStderr,
    launch.stderrWatch,
  );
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
  let isCleared = false;
  let cleanupDeadline = Number.POSITIVE_INFINITY;
  /** Ends what the program left behind, which may not go on writing. */
  const afterOwnEnd = async (): Promise<AgentEnd> => {
    const end = await own;
    signalGroup(child, "SIGKILL");
    const until = Math.min(now() + CLOSING_MS, cleanupDeadline);
    isCleared = (await endMarked(mark, until)).left.length === 0;
    if (isCleared) process.off(ENDING, atExit);
    if (child.pid !== undefined)
      await within(Math.min(until, cleanupDeadline) - now(), closed, undefined);
    // A process that could not be ended may still hold a pipe; nobody reads it any more.
    for (const pipe of child.stdio) pipe?.destroy();
    const collectedStderr = stderr();
    return {
      ...end,
      stdout: stdout(),
      stderr: collectedStderr.text,
      stderrWatchHit: collectedStderr.watchHit,
      cleanupConfirmed: isCleared,
    };
  };
  // A throw in there rejects `ended`, so whoever waits for the agent meets it.
  const ended = afterOwnEnd();
  return {
    pid: child.pid,
    isCleared: () => isCleared,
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
