/**
 * One confined launch from start to finish, for a check and for a probe alike.
 *
 * The check is staged, its control group is made, and the limits the kernel
 * holds are read back while the sandbox waits at its gate, so no check runs
 * under a limit nobody confirmed. The run then ends by itself or at a bound:
 * its time, its output or the caller's signal. Either way every process of it
 * is killed and the launch answers only once the kernel reports none left. A
 * launch that cannot say that answers `not-confined`.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { registerCleanup } from "../../plugin/shared/cleanup.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { CEILINGS, type CheckLaunch, type RunnerCode } from "./contract.ts";
import { failureOf, type Host, lineOf, serviceEnvironment } from "./host.ts";
import { type BoundedOutput, readBounded } from "./output.ts";
import { openPipe } from "./pipe.ts";
import {
  type ConfinementLimits,
  DESCRIPTORS,
  INPUTS,
  PROCEDURE,
  type ReadOnlyMount,
  sandboxArguments,
  scopeCommand,
} from "./sandbox.ts";
import { endScope, limitGap, scopeIn } from "./scope.ts";
import type { SyscallFilter } from "./seccomp.ts";
import {
  type HostCopy,
  openStage,
  stageCopies,
  stageFiles,
} from "./staging.ts";

/** How long the service manager may take to make the control group. */
const START_MS = 30_000;
/** How long a killed control group may take to empty. */
const END_MS = 10_000;

/** A host that was measured: what every launch on it is started with. */
export interface Profile {
  host: Host;
  limits: ConfinementLimits;
  filter: SyscallFilter;
  /** The runtime's files with the digests they had when the host was measured. */
  runtime: readonly HostCopy[];
}

/**
 * What a test changes in a launch to open one hole on purpose and see the
 * probe behind it report the hole. No public function takes one.
 */
export interface Seam {
  sandbox?: (args: string[]) => string[];
  command?: (command: string[], sandbox: string[]) => string[];
  /** Descriptors handed to the check after the named ones. */
  descriptors?: readonly number[];
  /** Leave what still runs in the control group when the check has ended. */
  leaveScope?: boolean;
}

interface LaunchOptions {
  /** Variables of the launcher itself, which the check must not see. */
  environment?: Record<string, string>;
  seam?: Seam;
  /** Pre-staged runtime from `stageRuntime`, verified once for a bounded scope. */
  runtime?: StagedRuntime;
}

/** A host runtime staged once under `/tmp/jig-check-*` for a bounded set of launches. */
export interface StagedRuntime {
  /** Remove the staged copies; safe to call more than once. */
  remove(): void;
}

interface StagedState {
  profile: Profile;
  mounts: readonly ReadOnlyMount[];
  removed: boolean;
}

/** What a staging handle holds: no caller can make one for another profile or after its removal. */
const STAGED = new WeakMap<StagedRuntime, StagedState>();

/** Stage `profile.runtime` once, verify every copy against its digest, and return a profile-bound handle. */
export function stageRuntime(
  profile: Profile,
): Outcome<StagedRuntime, "digest-mismatch" | "not-confined"> {
  const stage = openStage();
  if (!stage.ok) return notConfined(stage.failure.reason, stage.failure.cause);
  const { directory, remove } = stage.value;
  const runtimeDirectory = join(directory, "runtime");
  const made = attempt("unwritable", "the runtime could not be staged", () =>
    mkdirSync(runtimeDirectory, { mode: 0o700 }),
  );
  if (!made.ok) {
    remove();
    return notConfined(made.failure.reason, made.failure.cause);
  }
  const staged = stageCopies(runtimeDirectory, profile.runtime);
  if (!staged.ok) {
    remove();
    return staged.failure.code === "digest-mismatch"
      ? failed("digest-mismatch", staged.failure.reason, staged.failure.cause)
      : notConfined(staged.failure.reason, staged.failure.cause);
  }
  const handle: StagedRuntime = {
    remove: () => {
      const state = STAGED.get(handle);
      if (state === undefined || state.removed) return;
      state.removed = true;
      remove();
    },
  };
  STAGED.set(handle, { profile, mounts: staged.value, removed: false });
  return ok(handle);
}

/** How a run ended: by itself, or at the bound the host ended it for. */
type End = "exited" | "timeout" | "cancelled" | "too-large";

export interface ConfinedRun {
  end: End;
  /** The check's exit status when it ended by itself: 128 and the signal's number when a signal ended it, as the kernel does at the memory bound. */
  status: number;
  stdout: BoundedOutput;
  stderr: BoundedOutput;
  durationMs: number;
  /** The control group the run had, empty or gone by now. */
  group: string;
}

const notConfined = (reason: string, cause?: unknown) =>
  failed("not-confined", reason, cause);

/**
 * What a runtime's own functions read of `/proc` besides its processes, to
 * learn what machine it is on. Everything else there describes the host (its
 * keys, devices, mounts, boot line and settings) and is covered.
 */
const PROC_SHOWN = new Set([
  ...["self", "thread-self", "mounts", "net"],
  ...["cpuinfo", "meminfo", "stat", "uptime", "loadavg"],
]);

/** An empty file or directory over every other entry of `/proc`. */
function procMasks(directory: string): ReadOnlyMount[] {
  const emptyFile = join(directory, "empty");
  const emptyDirectory = join(directory, "nothing");
  writeFileSync(emptyFile, "", { flag: "wx", mode: 0o444 });
  mkdirSync(emptyDirectory, { mode: 0o555 });
  return readdirSync("/proc", { withFileTypes: true })
    .filter(({ name }) => !/^\d+$/.test(name) && !PROC_SHOWN.has(name))
    .map((entry) => ({
      source: entry.isDirectory() ? emptyDirectory : emptyFile,
      target: `/proc/${entry.name}`,
    }));
}

/** Everything one launch mounts, staged under `directory`. */
function stageMounts(
  directory: string,
  profile: Profile,
  check: CheckLaunch,
  runtime?: StagedRuntime,
): Outcome<
  { mounts: ReadOnlyMount[]; masks: ReadOnlyMount[] },
  "invalid" | "digest-mismatch" | "unwritable" | "not-confined"
> {
  const runtimeDirectory = join(directory, "runtime");
  const prepared = attempt(
    "unwritable",
    "the launch could not be staged",
    () => {
      if (runtime === undefined) mkdirSync(runtimeDirectory, { mode: 0o700 });
      return procMasks(directory);
    },
  );
  if (!prepared.ok) return prepared;
  let mounts: ReadOnlyMount[];
  if (runtime !== undefined) {
    const state = STAGED.get(runtime);
    if (state === undefined || state.profile !== profile)
      return notConfined("the staged runtime does not belong to this profile");
    if (state.removed)
      return notConfined("the staged runtime has already been removed");
    mounts = [...state.mounts];
  } else {
    const staged = stageCopies(runtimeDirectory, profile.runtime);
    if (!staged.ok) return staged;
    mounts = [...staged.value];
  }
  for (const [target, files] of [
    [PROCEDURE, check.program],
    [INPUTS, check.inputs],
  ] as const) {
    const source = join(directory, target);
    const staged = stageFiles(source, files);
    if (!staged.ok) return staged;
    mounts.push({ source, target });
  }
  return ok({ mounts, masks: prepared.value });
}

/** A staging failure as the runner answers it: a bad file is the check's, a directory that cannot be written the host's. */
function stagingFailure(failure: {
  code: "invalid" | "digest-mismatch" | "unwritable" | "not-confined";
  reason: string;
}) {
  if (failure.code === "digest-mismatch")
    return failed("digest-mismatch", failure.reason);
  if (failure.code === "invalid")
    return failed(
      "check-failed",
      `the check could not start: ${failure.reason}`,
    );
  return notConfined(failure.reason);
}

interface Started {
  child: Bun.Subprocess<Uint8Array, number, number>;
  /** The host's ends of the check's output and error streams. */
  output: { stdout: number; stderr: number };
  unit: string;
  /** Holds the sandbox back until something is written to it. */
  gate: number;
  /** Where bubblewrap reports that the check ran and how it exited. */
  statusFile: string;
}

/** Start the launcher, with the sandbox waiting at its gate. */
function start(
  directory: string,
  staged: { mounts: ReadOnlyMount[]; masks: ReadOnlyMount[] },
  profile: Profile,
  check: CheckLaunch,
  options: LaunchOptions,
): Started {
  const { host, limits, filter } = profile;
  const seam = options.seam ?? {};
  const unit = `jig-check-${randomUUID()}.scope`;
  const plain = sandboxArguments({ limits, ...staged });
  const sandbox = seam.sandbox?.(plain) ?? plain;
  const command = scopeCommand({
    programs: host.programs,
    unit,
    limits,
    lifetimeMs: START_MS + timeoutOf(check) + END_MS,
    program: check.program[0].path,
  });
  const files = {
    arguments: join(directory, "arguments"),
    filter: join(directory, "filter"),
    status: join(directory, "status"),
  };
  writeFileSync(files.arguments, sandbox.map((arg) => `${arg}\0`).join(""));
  writeFileSync(files.filter, filter.program);
  const handed = [
    openSync(files.arguments, "r"),
    openSync(files.filter, "r"),
    openSync(files.status, "wx", 0o600),
  ] as const;
  // This process's copies of what the launcher is handed, and the ends of the
  // check's streams it reads, which it keeps once the launcher has started.
  using mine = new DisposableStack();
  for (const descriptor of handed) mine.adopt(descriptor, closeSync);
  using kept = new DisposableStack();
  const stream = () => {
    const { read, write } = openPipe();
    mine.adopt(write, closeSync);
    return { read: kept.adopt(read, closeSync), write };
  };
  const [stdout, stderr] = [stream(), stream()];
  const child = Bun.spawn(seam.command?.(command, sandbox) ?? command, {
    cwd: "/",
    env: {
      ...serviceEnvironment(host.runtimeDirectory),
      ...options.environment,
    },
    // In the order of `DESCRIPTORS`, from 3. The runtime marks every other
    // descriptor of this process to close when the launcher starts.
    stdio: [
      new TextEncoder().encode(check.request),
      stdout.write,
      stderr.write,
      handed[0],
      handed[1],
      "socket-fd",
      handed[2],
      ...(seam.descriptors ?? []),
    ],
  });
  kept.move();
  return {
    child,
    output: { stdout: stdout.read, stderr: stderr.read },
    unit,
    gate: child.stdio[DESCRIPTORS.gate] as number,
    statusFile: files.status,
  };
}

/** The run's time, which no caller raises over the protocol's. */
const timeoutOf = (check: CheckLaunch) =>
  Math.min(Math.max(1, check.timeoutMs), CEILINGS.checkMs);

/** The control group of the launcher, once it is in its scope; `null` when it ended first or the wait was given up. */
async function enterScope(
  { child, unit }: Started,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const deadline = performance.now() + START_MS;
  while (child.exitCode === null && child.signalCode === null) {
    const listing = attempt("gone", "", () =>
      readFileSync(`/proc/${child.pid}/cgroup`, "utf8"),
    );
    const group = listing.ok ? scopeIn(listing.value, unit) : null;
    if (group !== null) return group;
    if (performance.now() > deadline || signal?.aborted) return null;
    await Bun.sleep(1);
  }
  return null;
}

/** The service manager's own kill of a unit, where the kernel cannot kill the group at once. */
class UnitKill {
  /** Why the service manager did not kill the unit, when it was asked and did not. */
  failure: JigError | null = null;
  readonly #host: Host;
  readonly #unit: string;
  constructor(host: Host, unit: string) {
    this.#host = host;
    this.#unit = unit;
  }
  run(): void {
    const { programs, runtimeDirectory } = this.#host;
    const asked = attempt("not-killed", "it could not be started", () =>
      Bun.spawnSync(
        [programs.systemctl, "--user", "kill", "--signal=SIGKILL", this.#unit],
        { env: serviceEnvironment(runtimeDirectory), timeout: END_MS },
      ),
    );
    const problem = asked.ok
      ? failureOf(asked.value, END_MS)
      : asked.failure.reason;
    if (problem !== null)
      this.failure = new JigError(
        "not-killed",
        `the service manager did not kill the check's unit: ${problem}`,
        asked.ok ? {} : { cause: asked.failure.cause },
      );
  }
}

interface Output {
  stdout: BoundedOutput;
  stderr: BoundedOutput;
}

/** Read the pipe to its end and close it then, not before: its number would be another file's while something still reads it. */
async function readPipe(
  descriptor: number,
  limit: number,
  onExceeded: () => void,
): Promise<BoundedOutput> {
  try {
    const stream = Bun.file(descriptor).stream();
    return await readBounded(stream, limit, onExceeded);
  } finally {
    closeSync(descriptor);
  }
}

/** Both streams once they end; they do when the group is empty, so waiting longer means something else holds them. */
async function collected(reading: Promise<Output>): Promise<Output | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((settle) => {
    timer = setTimeout(() => settle(null), END_MS);
  });
  try {
    return await Promise.race([reading, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `child` ended in the time a launch has to end; one that did not is killed. */
async function exitedWithin(child: Started["child"]): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((settle) => {
    timer = setTimeout(() => settle(false), END_MS);
  });
  try {
    const ended = await Promise.race([child.exited.then(() => true), late]);
    if (!ended) child.kill("SIGKILL");
    return ended;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How the check ended: the exit bubblewrap reported for it, or the signal that
 * ended bubblewrap and the check together; `null` when the check never started.
 */
function statusOf({ child, statusFile }: Started): number | null {
  const reported = /"exit-code": (\d+)/.exec(readFileSync(statusFile, "utf8"));
  if (reported !== null) return Number(reported[1]);
  const { signalCode } = child;
  if (signalCode === null) return null;
  const signal =
    typeof signalCode === "number" ? signalCode : constants.signals[signalCode];
  return 128 + signal;
}

function openGate(gate: number): void {
  try {
    writeSync(gate, "1");
  } catch (error) {
    swallow(
      error,
      "the sandbox ended before its gate opened; its exit says why",
    );
  }
}

/** Open the gate and wait for the first of the ways a run can end. */
async function firstEnd(
  { child, gate }: Started,
  overflow: Promise<End>,
  check: CheckLaunch,
): Promise<End> {
  const { promise, resolve } = Promise.withResolvers<End>();
  const cancel = () => resolve("cancelled");
  check.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => resolve("timeout"), timeoutOf(check));
  try {
    if (check.signal?.aborted) return "cancelled";
    openGate(gate);
    return await Promise.race([
      promise,
      overflow,
      child.exited.then((): End => "exited"),
    ]);
  } finally {
    clearTimeout(timer);
    check.signal?.removeEventListener("abort", cancel);
  }
}

/** What a run gave, read once nothing of it is left. */
async function resultOf(
  started: Started,
  end: End,
  reading: Promise<Output>,
): Promise<Outcome<Omit<ConfinedRun, "durationMs" | "group">, "not-confined">> {
  const output = await collected(reading);
  if (output === null)
    return notConfined(
      "something outside the sandbox holds the check's output",
    );
  if (!(await exitedWithin(started.child)))
    return notConfined("the check's launcher did not end and was killed");
  const status = statusOf(started);
  if (end === "exited" && status === null)
    return notConfined(
      `the sandbox could not be set up: ${lineOf(output.stderr.bytes) || "it said nothing"}`,
    );
  return ok({
    // A check may print past its bound and exit before the reader sees it.
    end: end === "exited" && output.stdout.exceeded ? "too-large" : end,
    status: status ?? 0,
    ...output,
  });
}

/**
 * Why a check did not start, once its launcher has ended: in the launcher's
 * own words when it ended by itself, else `otherwise`.
 */
async function notStarted(
  started: Started,
  reading: Promise<Output>,
  otherwise: string,
): Promise<Outcome<never, "not-confined">> {
  const result = await resultOf(started, "exited", reading);
  return result.ok ? notConfined(otherwise) : result;
}

/** Run a started launcher to its end, once its control group holds the limits. */
async function supervise(
  started: Started,
  { limits }: Profile,
  check: CheckLaunch,
  kill: UnitKill,
  leaveScope: boolean,
): Promise<Outcome<ConfinedRun, RunnerCode>> {
  const { child } = started;
  // A process told to stop ends the launcher, and with it what waits at the
  // gate; once the group is known, everything in it.
  using _launcher = registerCleanup(() => child.kill("SIGKILL"));
  const overflow = Promise.withResolvers<End>();
  const reading: Promise<Output> = Promise.all([
    readPipe(started.output.stdout, limits.outputBytes, () =>
      overflow.resolve("too-large"),
    ),
    readPipe(started.output.stderr, limits.diagnosticBytes, () => undefined),
  ]).then(([stdout, stderr]) => ({ stdout, stderr }));
  const group = await enterScope(started, check.signal);
  if (group === null) {
    // A launcher outside its scope runs nothing. One that entered it since is
    // at its gate, and ends with the unit.
    child.kill("SIGKILL");
    await child.exited;
    kill.run();
    return check.signal?.aborted
      ? failed("cancelled", "the check was cancelled before it started")
      : await notStarted(
          started,
          reading,
          "the service manager did not make the check's control group in time",
        );
  }
  const end = () =>
    endScope(group, {
      deadlineMs: END_MS,
      killUnit: () => kill.run(),
    });
  using _ended = registerCleanup(() => {
    if (!leaveScope) void end();
  });
  const gap = limitGap(group, limits);
  if (gap !== null) {
    // The gate stays shut, so nothing of the check runs.
    await end();
    return await notStarted(started, reading, gap);
  }
  const opened = performance.now();
  const ended = await firstEnd(started, overflow.promise, check);
  const durationMs = performance.now() - opened;
  if (!leaveScope && !(await end()))
    return notConfined("the check's processes could not be confirmed ended");
  const result = await resultOf(started, ended, reading);
  return result.ok ? ok({ ...result.value, durationMs, group }) : result;
}

/** Run `check` in the confinement `profile` describes. */
export async function launchConfined(
  profile: Profile,
  check: CheckLaunch,
  options: LaunchOptions = {},
): Promise<Outcome<ConfinedRun, RunnerCode>> {
  if (check.signal?.aborted)
    return failed("cancelled", "the check was cancelled before it started");
  const stage = openStage();
  if (!stage.ok) return notConfined(stage.failure.reason);
  const { directory, remove } = stage.value;
  try {
    const staged = stageMounts(directory, profile, check, options.runtime);
    if (!staged.ok) return stagingFailure(staged.failure);
    const started = attempt(
      "not-confined",
      "the check's launcher could not be started",
      () => start(directory, staged.value, profile, check, options),
    );
    if (!started.ok) return started;
    const kill = new UnitKill(profile.host, started.value.unit);
    try {
      const run = await supervise(
        started.value,
        profile,
        check,
        kill,
        options.seam?.leaveScope ?? false,
      );
      if (run.ok || run.failure.code !== "not-confined") return run;
      const { reason, cause } = run.failure;
      return notConfined(reason, cause ?? kill.failure ?? undefined);
    } finally {
      closeSync(started.value.gate);
    }
  } finally {
    remove();
  }
}
