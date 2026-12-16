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
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { CEILINGS, type CheckLaunch, type RunnerCode } from "./contract.ts";
import { type Host, serviceEnvironment } from "./host.ts";
import { type BoundedOutput, readBounded } from "./output.ts";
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
): Outcome<
  { mounts: ReadOnlyMount[]; masks: ReadOnlyMount[] },
  "invalid" | "digest-mismatch" | "unwritable"
> {
  const runtimeDirectory = join(directory, "runtime");
  const prepared = attempt(
    "unwritable",
    "the launch could not be staged",
    () => {
      mkdirSync(runtimeDirectory, { mode: 0o700 });
      return procMasks(directory);
    },
  );
  if (!prepared.ok) return prepared;
  const runtime = stageCopies(runtimeDirectory, profile.runtime);
  if (!runtime.ok) return runtime;
  const mounts = [...runtime.value];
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
  code: "invalid" | "digest-mismatch" | "unwritable";
  reason: string;
}) {
  if (failure.code === "digest-mismatch")
    return failed("digest-mismatch", failure.reason);
  return failure.code === "invalid"
    ? failed("check-failed", `the check could not start: ${failure.reason}`)
    : notConfined(failure.reason);
}

interface Started {
  child: Bun.Subprocess<Uint8Array, "pipe", "pipe">;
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
  try {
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
        "pipe",
        "pipe",
        handed[0],
        handed[1],
        "socket-fd",
        handed[2],
        ...(seam.descriptors ?? []),
      ],
    });
    return {
      child,
      unit,
      gate: child.stdio[DESCRIPTORS.gate] as number,
      statusFile: files.status,
    };
  } finally {
    for (const descriptor of handed) closeSync(descriptor);
  }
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

/** Ask the service manager to kill the unit, where the kernel cannot kill the group at once. */
function killUnit(host: Host, unit: string): void {
  Bun.spawnSync(
    [host.programs.systemctl, "--user", "kill", "--signal=SIGKILL", unit],
    { env: serviceEnvironment(host.runtimeDirectory), timeout: END_MS },
  );
}

/** What the launcher or bubblewrap said, for a person: one bounded line. */
const said = (output: BoundedOutput) =>
  new TextDecoder()
    .decode(output.bytes)
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 500) || "it said nothing";

interface Output {
  stdout: BoundedOutput;
  stderr: BoundedOutput;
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
  await started.child.exited;
  const status = statusOf(started);
  if (end === "exited" && status === null)
    return notConfined(
      `the sandbox could not be set up: ${said(output.stderr)}`,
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
  { host, limits }: Profile,
  check: CheckLaunch,
  leaveScope: boolean,
): Promise<Outcome<ConfinedRun, RunnerCode>> {
  const { child, unit } = started;
  // A process told to stop ends the launcher, and with it what waits at the
  // gate; once the group is known, everything in it.
  using _launcher = registerCleanup(() => child.kill("SIGKILL"));
  const overflow = Promise.withResolvers<End>();
  const reading: Promise<Output> = Promise.all([
    readBounded(child.stdout, limits.outputBytes, () =>
      overflow.resolve("too-large"),
    ),
    readBounded(child.stderr, limits.diagnosticBytes, () => undefined),
  ]).then(([stdout, stderr]) => ({ stdout, stderr }));
  const group = await enterScope(started, check.signal);
  if (group === null) {
    // A launcher outside its scope runs nothing. One that entered it since is
    // at its gate, and ends with the unit.
    child.kill("SIGKILL");
    await child.exited;
    killUnit(host, unit);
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
      killUnit: () => killUnit(host, unit),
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
    const staged = stageMounts(directory, profile, check);
    if (!staged.ok) return stagingFailure(staged.failure);
    const started = attempt(
      "not-confined",
      "the check's launcher could not be started",
      () => start(directory, staged.value, profile, check, options),
    );
    if (!started.ok) return started;
    try {
      return await supervise(
        started.value,
        profile,
        check,
        options.seam?.leaveScope ?? false,
      );
    } finally {
      closeSync(started.value.gate);
    }
  } finally {
    remove();
  }
}
