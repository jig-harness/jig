/** Runs a stage with bounded output, process cleanup and parent-death supervision. */
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { Outcome } from "../../shared/outcome.ts";
import type { PassUsage } from "../../shared/outbound/provider-cost.ts";
import type { ProviderRefusal } from "../../shared/outbound/provider-refusal.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import {
  captureIdentity,
  isAlive,
  thisHost,
  type ProcessIdentity,
} from "../../shared/liveness.ts";
import { processTable } from "../../shared/process-table.ts";
import { currentMs } from "../../shared/time.ts";
import { QuestionTail } from "./question-tail.ts";
import { QUESTION_PREFIX } from "./session.ts";
import { NO_WATCH, watchWindowsTree } from "./windows-tree.ts";
import { registerStageProcess } from "./launch-supervision.ts";
import { StageStream } from "./stream-redact.ts";

const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const QUESTION_CHARS = 1000;
/** How long a pass stopped at its deadline has to end before it is killed. */
const STOP_GRACE_MS = 10_000;
/** How long the wrapper waits, once the stage exited, for the rest of its output and for its descendants to end. */
const DRAIN_MS = 2000;
const DEFAULT_OPTIONS: RunOptions = { keepOutput: false, deadlineSec: 0 };
/** How much of the start of a kept output the wrapper keeps, where a vendor prints its session id. */
const HEAD_CHARS = 8192;

export interface Ran {
  started?: number;
  exited?: number;
  output?: string;
  /** The end of the stage's error output, where the wrapper kept it. */
  errors?: string;
  /** Per-stream reconstruction for startup notices whose chunks interleave. */
  startupOutput?: string;
  code: number | null;
  signal: string | null;
  /** The stage's last `Question:` line, where the wrapper kept it. */
  said?: string;
  /** Observed process cleanup could not be confirmed, so no exit is published. */
  unconfirmed?: true;
  interrupted?: true;
  /** The wrapper stopped the stage at its deadline. */
  timedOut?: true;
  /** The start of a kept output, where a vendor prints its header (a Codex pass's session id). */
  head?: string;
  /** The owned child pid, also kept when a rapid exit prevents identity capture. */
  pid?: number;
  /** Usage accumulated from the complete streamed output, never from its retained tail. */
  usage?: PassUsage | null;
  /** Whether the stage exited but a surviving pipe prevented its complete output from being read. */
  outputTruncated?: boolean;
  /** Model resolved for the command, when the harness omits it from usage. */
  model?: string | null;
  /** Provider refusal accumulated from the complete streamed output, never from its retained tail. */
  refusal?: ProviderRefusal | null;
}

/** How the wrapper runs a stage: whether it keeps its last question, or only the end of its error output, and the deadline it enforces itself (seconds, `0` for none). */
export interface RunOptions {
  keepOutput: boolean;
  keepErrors?: boolean;
  deadlineSec: number;
  /** Exact secrets replaced in the stage's output as it streams (`stream-redact.ts`); a stage with any has both streams piped. */
  secrets?: readonly string[];
  usageCollector?: {
    write(chunk: string): void;
    finish(): PassUsage | null;
    refusal?(): ProviderRefusal | null;
  };
  owner?: {
    id: string;
    token: string;
    wrapper: ProcessIdentity;
    supervisor: ProcessIdentity;
    remember?: (identity: ProcessIdentity) => Promise<Outcome<void>>;
  };
}

/** Fast POSIX signal probe on process group `-pid`: `false` means zero processes (including zombies) exist in the group. */
function groupSignalAnswers(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

/** Whether a process group still has a live (non-zombie) member. */
async function groupAlive(pid: number): Promise<boolean> {
  if (!groupSignalAnswers(pid)) return false;
  const rows = await processTable();
  if (rows === null) return true;
  const group = rows.find((row) => row.pid === pid)?.pgid ?? pid;
  return rows.some((row) => row.pgid === group && !row.stat.startsWith("Z"));
}

/** Minimum gap between process-table zombie checks while draining a killed group. */
const GROUP_TABLE_POLL_MS = 100;

/** Kill what is left of a pass's group and wait, briefly, for it to end. */
async function endGroup(
  pid: number | undefined,
  signalTree: (name: NodeJS.Signals) => void,
): Promise<boolean> {
  if (pid === undefined || !(await groupAlive(pid))) return true;
  signalTree("SIGKILL");
  const gone = currentMs() + DRAIN_MS;
  let lastTableAt = currentMs();
  while (currentMs() < gone) {
    if (!groupSignalAnswers(pid)) return true;
    if (currentMs() - lastTableAt >= GROUP_TABLE_POLL_MS) {
      lastTableAt = currentMs();
      if (!(await groupAlive(pid))) return true;
    }
    await Bun.sleep(20);
  }
  return !(await groupAlive(pid));
}

/** The timers that stop a pass at its deadline: a signal, then a kill after the grace. */
function armDeadline(
  deadlineSec: number,
  signalTree: (name: NodeJS.Signals) => void,
  endTree: () => Promise<void>,
  reached: () => void = () => undefined,
): ReturnType<typeof setTimeout>[] {
  const timers: ReturnType<typeof setTimeout>[] = [];
  if (deadlineSec <= 0) return timers;
  timers.push(
    setTimeout(() => {
      reached();
      console.error(
        `jig dispatch run: the pass ran past its ${deadlineSec}s deadline; stopping it`,
      );
      signalTree("SIGTERM");
      timers.push(
        setTimeout(() => {
          signalTree("SIGKILL");
          void endTree();
        }, STOP_GRACE_MS),
      );
    }, deadlineSec * 1000),
  );
  return timers;
}

/** Wait, briefly, for the last of a pass's output; a pipe a surviving descendant holds open is let go. */
async function drainOutput(
  child: ChildProcess,
  drained: () => boolean,
): Promise<boolean> {
  const until = currentMs() + DRAIN_MS;
  while (!drained() && currentMs() < until) await Bun.sleep(20);
  if (drained()) return true;
  releasePipe(child);
  return false;
}

/** Forward `data` to `to`, pausing `from` while `to` is full. */
function relay(
  to: NodeJS.WriteStream,
  data: Buffer | string,
  from: Readable | null,
): void {
  if (data.length === 0) return;
  if (!to.write(data)) {
    from?.pause();
    to.once("drain", () => from?.resume());
  }
}

/** The stage's standard streams: both piped where its output is kept or its secrets replaced. */
function stageStdio(
  options: RunOptions,
  redacts: boolean,
): ["inherit", "pipe" | "inherit", "pipe" | "inherit"] | "inherit" {
  if (options.keepOutput || redacts) return ["inherit", "pipe", "pipe"];
  return options.keepErrors === true
    ? ["inherit", "inherit", "pipe"]
    : "inherit";
}

/** Let go of a pass's output pipe that a surviving descendant holds open. */
function releasePipe(child: ChildProcess): void {
  child.stdout?.removeAllListeners("data");
  child.stdout?.destroy();
  child.stderr?.removeAllListeners("data");
  child.stderr?.destroy();
}

export function runStage(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  options: RunOptions = DEFAULT_OPTIONS,
): Promise<Ran> {
  return new Promise((settle) => {
    const started = currentMs();
    let output = "";
    let head = "";
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const secrets = options.secrets ?? [];
    const out = new StageStream(secrets);
    const err = new StageStream(secrets);
    // A pass under a deadline leads its own process group, so the deadline reaches what the agent started too.
    const grouped =
      (options.owner !== undefined || options.deadlineSec > 0) &&
      process.platform !== "win32";
    // Windows has no process group to signal; its tree is walked and ended by identity.
    const treed =
      (options.owner !== undefined || options.deadlineSec > 0) &&
      process.platform === "win32";
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd,
      env,
      detached: grouped,
      stdio: stageStdio(options, out.redacts),
    });
    const watch = treed
      ? watchWindowsTree(
          child.pid,
          () => child.exitCode === null && child.signalCode === null,
        )
      : NO_WATCH;
    let treeEnded = true;
    const endWindowsTree = async () => {
      treeEnded = (await watch.end()) && treeEnded;
    };
    const signalTree = (name: NodeJS.Signals) => {
      if (grouped && child.pid !== undefined) {
        try {
          process.kill(-child.pid, name);
          return;
        } catch (error) {
          swallow(error, "the pass's group is gone or unsignalable");
        }
      }
      child.kill(name);
    };
    const tail = new QuestionTail(
      QUESTION_PREFIX,
      QUESTION_CHARS,
      options.secrets,
    );
    let drained = child.stdout === null;
    const keepCombined = (decoded: string) => {
      output = (output + decoded).slice(-8192);
      if (head.length < HEAD_CHARS)
        head = (head + decoded).slice(0, HEAD_CHARS);
    };
    const toTail = (data: Buffer | string) =>
      tail.write(typeof data === "string" ? Buffer.from(data) : data);
    child.stdout?.on("data", (chunk: Buffer) => {
      const { text, forward } = out.take(chunk);
      options.usageCollector?.write(text);
      stdout = (stdout + text).slice(-8192);
      keepCombined(text);
      relay(process.stdout, forward, child.stdout);
      toTail(forward);
    });
    child.stdout?.on("end", () => {
      const { text, forward } = out.finish();
      options.usageCollector?.write(text);
      stdout = (stdout + text).slice(-8192);
      output = (output + text).slice(-8192);
      relay(process.stdout, forward, null);
      toTail(forward);
      drained = true;
    });
    let stderrDrained = child.stderr === null;
    child.stderr?.on("data", (chunk: Buffer) => {
      const { text, forward } = err.take(chunk);
      stderr = (stderr + text).slice(-8192);
      keepCombined(text);
      relay(process.stderr, forward, child.stderr);
    });
    child.stderr?.on("end", () => {
      const { text, forward } = err.finish();
      stderr = (stderr + text).slice(-8192);
      output = (output + text).slice(-8192);
      relay(process.stderr, forward, null);
      stderrDrained = true;
    });
    let stopping = false;
    const stop = (name: NodeJS.Signals) => {
      if (ended || stopping) return;
      stopping = true;
      // The first stop decides the cause: a host signal or fault ends the
      // deadline, so a deadline that passes while the stopped stage is still
      // in its grace never also marks the pass as timed out.
      for (const timer of timers) clearTimeout(timer);
      timers.length = 0;
      signalTree(name);
      timers.push(setTimeout(() => signalTree("SIGKILL"), STOP_GRACE_MS));
    };
    const forward = (name: NodeJS.Signals) => stop(name);
    for (const name of FORWARDED) process.on(name, forward);
    const timers = armDeadline(
      options.deadlineSec,
      stop,
      () => endWindowsTree(),
      () => {
        timedOut = true;
      },
    );
    const parentWatch = watchOwner(options.owner, () => ended, stop);
    registerChild(child, options.owner, () => ended, stop);
    let ended = false;
    const done = async (code: number | null, signal: string | null) => {
      if (ended) return;
      ended = true;
      if (parentWatch !== null) clearInterval(parentWatch);
      const exited = currentMs();
      for (const timer of timers) clearTimeout(timer);
      watch.stopSampling();
      // What the agent started can outlive it; the exit is published once the group has ended.
      if (grouped) treeEnded = await endGroup(child.pid, signalTree);
      await endWindowsTree();
      for (const name of FORWARDED) process.off(name, forward);
      const outputDrained = await drainOutput(
        child,
        () => drained && stderrDrained,
      );
      tail.end();
      settle({
        code,
        signal,
        ...(child.pid === undefined ? {} : { pid: child.pid }),
        started,
        exited,
        output,
        startupOutput: `${stdout}\n${stderr}`,
        ...(child.stderr === null ? {} : { errors: stderr }),
        ...(!treeEnded ? { unconfirmed: true as const } : {}),
        ...(stopping ? { interrupted: true as const } : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
        outputTruncated: !outputDrained,
        ...(head === "" ? {} : { head }),
        ...(options.usageCollector === undefined
          ? {}
          : { usage: options.usageCollector.finish() }),
        ...(options.usageCollector?.refusal === undefined
          ? {}
          : { refusal: options.usageCollector.refusal() }),
        ...(options.keepOutput && tail.question !== ""
          ? { said: tail.question }
          : {}),
      });
    };
    child.on("error", (error) => {
      console.error(`jig dispatch run: ${error.message}`);
      void done(127, null);
    });
    child.on("exit", (code, signal) => void done(code, signal));
  });
}

const OWNER_POLL_MS = process.platform === "win32" ? 5000 : 1000;

/** Parent death is sampled separately from the stage's deadline. */
function watchOwner(
  owner: RunOptions["owner"],
  ended: () => boolean,
  stop: (signal: NodeJS.Signals) => void,
): ReturnType<typeof setInterval> | null {
  if (owner === undefined) return null;
  let checking = false;
  let parentConfirmed = false;
  return setInterval(() => {
    if (checking || ended()) return;
    // On POSIX, once the wrapper's identity is confirmed as our direct parent,
    // `getppid()` changes immediately on parent exit (including zombies), so
    // an unchanged `process.ppid` proves the parent lives with zero forks.
    if (
      parentConfirmed &&
      process.platform !== "win32" &&
      owner.wrapper.pid > 1 &&
      process.ppid === owner.wrapper.pid
    )
      return;
    checking = true;
    void isAlive(owner.wrapper, thisHost())
      .then((verdict) => {
        if (!verdict.ok) return;
        if (verdict.value.state === "dead") {
          if (!ended()) stop("SIGTERM");
          return;
        }
        if (
          process.platform !== "win32" &&
          owner.wrapper.pid > 1 &&
          process.ppid === owner.wrapper.pid
        )
          parentConfirmed = true;
      })
      .finally(() => {
        checking = false;
      });
  }, OWNER_POLL_MS);
}

/** The asynchronous identity read is bound only while the child handle owns the pid. */
function registerChild(
  child: ChildProcess,
  owner: RunOptions["owner"],
  ended: () => boolean,
  stop: (signal: NodeJS.Signals) => void,
): void {
  if (owner === undefined || child.pid === undefined) return;
  void captureIdentity(child.pid, owner.remember !== undefined).then(
    async (identity) => {
      if (ended() || child.exitCode !== null || child.signalCode !== null)
        return;
      const registered = identity.ok
        ? registerStageProcess(
            owner.id,
            owner.token,
            "child",
            identity.value,
            owner.supervisor,
          )
        : identity;
      const witnessed =
        registered.ok && identity.ok && owner.remember !== undefined
          ? await owner.remember(identity.value)
          : registered;
      if (!witnessed.ok) {
        swallow(witnessed.failure.cause, witnessed.failure.reason);
        console.error(
          `jig dispatch run: ${witnessed.failure.reason}; stopping the stage`,
        );
        stop("SIGTERM");
      }
    },
  );
}
