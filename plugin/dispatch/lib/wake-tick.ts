/**
 * Waking one repository's tick (`shared/wake.ts`): a command that wrote a
 * record the tick reads asks for `jig dispatch --apply --repo <path>` soon,
 * rather than at the next timer sweep. The repository is named by its path
 * in the machine file, so the tick it starts is the one the timer would run
 * for it, and the machine file alone decides what that tick starts.
 *
 * The wake lives under the dispatcher's state directory, one folder per
 * repository path (`wake/<digest>/`). `wakeTick` records the request and,
 * when no waiter holds the wake, starts one: this file, run detached in a
 * session of its own, so it outlives the command that asked. The waiter runs
 * the tick the way the installed timer does: the job's own launcher command
 * and environment, read back from the scheduler, with `dispatch --apply
 * --repo <path>` as its arguments. A systemd job is read as systemd runs it,
 * its drop-ins applied (`runtime/systemd-dropins.ts`), so a drop-in's
 * wrapper that gives the timer's tick a credential gives the woken tick the
 * same. File-backed systemd credentials use a transient service so the
 * manager loads them for the wrapper. A job that cannot be reproduced runs no tick, and the
 * request waits for the timer's. With no timer installed it runs this copy
 * of the plugin's `jig.ts`. The launcher is told it runs a woken tick
 * (`JIG_LAUNCHER_ROLE=wake`), so the plugin is not upgraded first: that is
 * the timer's, and a woken tick is to run soon. A tick that ends with exit 3
 * found its repository or the act lock held and is tried again after the
 * minute. The waiter's notes, and each
 * run's command, exit code and output, go to `last-run.log` beside the wake.
 *
 * `JIG_WAKE_COMMAND`, a JSON array, names the command a test runs in place
 * of the tick's launcher; the tick's arguments follow it.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  statSync,
  truncateSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { log } from "../../shared/log.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { originRepo, repoOfName } from "../../shared/outbound/github-scope.ts";
import { run } from "../../shared/proc.ts";
import {
  requestReasons,
  requestRequesters,
  requestWake,
  type WaitEnd,
  waitAndRun,
  wakeDir,
} from "../../shared/wake.ts";
import {
  formatWakePulls,
  joinCauses,
  WAKE_CAUSE,
  WAKE_PULLS_ENV,
  type WakePull,
  wakePullsFromReasons,
} from "./tick-starter.ts";
import { stateRoot } from "../receipts.ts";
import {
  MIN_TICK_DEADLINE_MS,
  readMachineConfig,
  tickDeadlineMs,
} from "./machine-config.ts";
import { currentIso } from "../../shared/time.ts";
import type { DoctorCheck } from "../../runtime/component.ts";
import type {
  EffectiveJob,
  FileCredential,
} from "../../runtime/systemd-dropins.ts";
import { runSystemdWake, systemdWakeSupport } from "./systemd-wake.ts";

/** The exit of a tick that found another holding its repository or the act lock (`dispatch/cli.ts`). */
const LOCK_HELD_EXIT = 3;

const PLUGIN = resolve(import.meta.dir, "..", "..");
const BUNFIG = join(PLUGIN, "gc", "bunfig.toml");
const JIG = join(PLUGIN, "jig.ts");

/** The variables a session holds that the timer's tick does not: the line's, the drive's, the agent tools' and Orca's. */
const SESSION_VARIABLE = /^(?:JIG_|DRIVE_PR_|CLAUDE|CODEX_|ORCA_)/;
/** The variables a session holds that no tick reads as its own. */
export const LINE_VARIABLE =
  /^(?:JIG_LAUNCH$|JIG_DISPATCHED_FROM$|JIG_WAKE_PULLS$|DRIVE_PR_)/;

function environment(drop: RegExp): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !drop.test(entry[0]),
    ),
  );
}

/** What a tick a detached waiter runs names as its starter. */
const WAKE_STARTER = "wake";

/**
 * `env` naming what started the tick (`tick-starter.ts`): the wake waiter,
 * `wake`, or the requester whose own process is the waiter (`local`, the
 * local loop). It holds even when the command sets its own launcher role on
 * the way, and replaces the starter of the session that asked.
 */
function woken(
  env: Record<string, string>,
  requesters: readonly string[] = [],
  reasons: readonly string[] = [],
): Record<string, string> {
  const pulls = wakePullsFromReasons(reasons);
  const next: Record<string, string> = {
    ...env,
    JIG_STARTED_BY:
      requesters.length === 0 ? WAKE_CAUSE : joinCauses(requesters),
  };
  if (pulls.length > 0) next[WAKE_PULLS_ENV] = formatWakePulls(pulls);
  else delete next[WAKE_PULLS_ENV];
  return next;
}

/** The tick the waiter runs: its command, environment and deadline. */
interface TickCall {
  argv: string[];
  env: Record<string, string>;
  timeoutSec: number;
  credentials?: FileCredential[];
}

interface TimerCall {
  prefix: string[];
  env: Record<string, string>;
  unset?: string[];
  credentials?: FileCredential[];
}

const tickArgs = (path: string) => ["dispatch", "--apply", "--repo", path];
const DEFAULT_DEADLINE_SEC = MIN_TICK_DEADLINE_MS / 1000;
/** The time past the launcher's own deadline the waiter gives it to stop the tick. */
const GRACE_SEC = 60;

/** The command a test names in place of the launcher: `null` for none, or why it does not read. */
function testCommand(): Outcome<string[] | null, "unstarted"> {
  const text = process.env.JIG_WAKE_COMMAND;
  if (!text) return ok(null);
  const parsed = attempt("unstarted", "JIG_WAKE_COMMAND does not read", () =>
    JSON.parse(text),
  );
  if (!parsed.ok) return parsed;
  const words: unknown = parsed.value;
  return Array.isArray(words) &&
    words.length > 0 &&
    words.every((word) => typeof word === "string")
    ? ok(words as string[])
    : failed("unstarted", "JIG_WAKE_COMMAND must be a JSON array of strings");
}

/**
 * The installed timer's launcher command (up to `--`) and environment;
 * `null` only when no timer is installed, and `malformed` when the installed
 * job is incomplete; or why the scheduler cannot be read.
 */
async function installedTimer(): Promise<
  Outcome<TimerCall | null, "malformed" | "unsupported" | "unreadable">
> {
  const { dispatchJobSpec } = await import("../install.ts");
  const { detectScheduler, snapshotScheduler, launcherDirectory } =
    await import("../../runtime/scheduler.ts");
  const { jobPresent, readInstalledJob } = await import(
    "../../runtime/installed-job.ts"
  );
  const scheduler = detectScheduler();
  if (!scheduler.ok) return scheduler;
  const read = await snapshotScheduler(scheduler.value, dispatchJobSpec(5));
  if (!read.ok) return read;
  const snapshot = read.value;
  if (!jobPresent(snapshot)) return ok(null);
  const job = readInstalledJob(snapshot);
  const separator = job?.command.indexOf("--") ?? -1;
  if (
    job === null ||
    separator < 1 ||
    ["launcher.ts", "bunfig.toml"].some(
      (name) =>
        typeof snapshot.launcher[
          join(launcherDirectory(snapshot.spec), name)
        ] !== "string",
    )
  )
    return failed(
      "malformed",
      "the installed timer is incomplete or malformed",
    );
  if (scheduler.value !== "systemd")
    return ok({ prefix: job.command.slice(0, separator + 1), env: job.env });
  return systemdTimer(job, separator, `${snapshot.spec.name}.service`);
}

/**
 * The systemd job's tick prefix and environment as systemd runs them, its
 * drop-ins applied: the command a drop-in puts in place of the base file's
 * (a wrapper that resolves a credential, say) must end with the job's own
 * `jig.ts` arguments, which the tick's take the place of; or why that
 * command cannot be run for one repository.
 */
async function systemdTimer(
  job: { command: string[]; env: Record<string, string> },
  separator: number,
  unit: string,
): Promise<Outcome<TimerCall, "unsupported" | "unreadable">> {
  const { readDropIns, effectiveJob, userSpecifiers } = await import(
    "../../runtime/systemd-dropins.ts"
  );
  const dropIns = await readDropIns(unit);
  if (!dropIns.ok) return dropIns;
  const effective = effectiveJob(job, dropIns.value, userSpecifiers(unit), {
    systemdCredentials: true,
  });
  if (!effective.ok) return effective;
  const { command, env, unset, credentials } = effective.value;
  const refusal = credentialContextRefusal(effective.value);
  if (refusal !== null) return failed("unsupported", refusal);
  const args = job.command.slice(separator + 1);
  const tail = command.slice(command.length - args.length);
  if (
    command.length <= args.length ||
    tail.some((word, at) => word !== args[at])
  )
    return failed(
      "unsupported",
      `the command systemd runs does not end with the job's ${args.length} arguments (the command's own words are not printed: they may carry a credential)`,
    );
  return ok({
    prefix: command.slice(0, command.length - args.length),
    env,
    unset,
    ...(credentials ? { credentials } : {}),
  });
}

function credentialContextRefusal({
  command,
  env,
  credentials,
}: EffectiveJob): string | null {
  if (!credentials) return null;
  if (!isAbsolute(command[0] ?? ""))
    return "a credential-backed ExecStart= must name its program by absolute path";
  if (Object.hasOwn(env, "CREDENTIALS_DIRECTORY"))
    return "Environment= overrides the credential directory supplied by systemd";
  return null;
}

/** Whether the installed job can supply the timer's context for a wake. */
export async function wakeDoctorCheck(): Promise<DoctorCheck> {
  const id = "dispatch:wake";
  const timer = await installedTimer();
  if (!timer.ok)
    return {
      id,
      status: "warn",
      detail: `waking is off: ${timer.failure.reason}`,
    };
  if (timer.value?.credentials) {
    const support = await systemdWakeSupport(timer.value.credentials);
    if (!support.ok)
      return {
        id,
        status: "warn",
        detail: `waking is off: ${support.failure.reason}`,
      };
  }
  return {
    id,
    status: "pass",
    detail: "the wake waiter can prepare a repository tick",
  };
}

/** How the waiter runs the tick for the repository at `path`. */
export async function tickCall(
  path: string,
  by: string = WAKE_STARTER,
): Promise<Outcome<TickCall, "unstarted">> {
  const test = testCommand();
  if (!test.ok) return test;
  if (test.value !== null)
    return ok({
      argv: [...test.value, ...tickArgs(path)],
      env: woken(environment(LINE_VARIABLE), [by]),
      timeoutSec: DEFAULT_DEADLINE_SEC,
    });
  let installed: Awaited<ReturnType<typeof installedTimer>>;
  try {
    installed = await installedTimer();
  } catch (error) {
    return failed(
      "unstarted",
      `the installed timer does not read: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  if (!installed.ok)
    return failed(
      "unstarted",
      installed.failure.code === "unsupported"
        ? `the timer's command cannot be run for one repository, so no tick runs without what the timer's tick has, and the request is left for the timer's next tick: ${installed.failure.reason}`
        : `the installed timer does not read: ${installed.failure.reason}`,
      installed.failure.cause,
    );
  if (installed.value === null) return ownCall(path, by);
  return ok(timerCall(installed.value, path, by));
}

/** The tick for a machine with no installed timer: this checkout's own `jig.ts`. */
function ownCall(path: string, by: string): Outcome<TickCall, "unstarted"> {
  const machine = readMachineConfig();
  if (!machine.ok)
    return failed(
      "unstarted",
      `the machine configuration does not read: ${machine.failure.reason}`,
      machine.failure.cause,
    );
  return ok({
    argv: [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      JIG,
      ...tickArgs(path),
    ],
    env: woken(environment(LINE_VARIABLE), [by]),
    timeoutSec:
      (machine.value === null
        ? DEFAULT_DEADLINE_SEC
        : tickDeadlineMs(machine.value) / 1000) + GRACE_SEC,
  });
}

/** The tick as the installed timer runs it: its command and environment, which the requesting session's variables the timer clears do not survive. */
function timerCall(timer: TimerCall, path: string, by: string): TickCall {
  const deadline = Number(timer.env.JIG_LAUNCHER_DEADLINE_SEC);
  const env = woken(
    {
      ...(timer.credentials ? {} : environment(SESSION_VARIABLE)),
      ...timer.env,
      JIG_LAUNCHER_ROLE: "wake",
    },
    [by],
  );
  for (const name of timer.unset ?? [])
    if (!(name in timer.env)) delete env[name];
  return {
    argv: [...timer.prefix, ...tickArgs(path)],
    env,
    ...(timer.credentials ? { credentials: timer.credentials } : {}),
    timeoutSec:
      (Number.isSafeInteger(deadline) && deadline > 0
        ? deadline
        : DEFAULT_DEADLINE_SEC) + GRACE_SEC,
  };
}

/** The wake of the repository at `path`. */
export function tickWakeDir(path: string, root = stateRoot()): string {
  return wakeDir(root, path);
}

const logPath = (dir: string) => join(dir, "last-run.log");
/** The size past which a waiter starts the log over. */
const LOG_BYTES = 256 * 1024;

/** Start the waiter for the repository at `path`, detached, in a session of its own, its output to the wake's log. */
function startWaiter(path: string, dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = openSync(logPath(dir), "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      ["--no-env-file", `--config=${BUNFIG}`, import.meta.path, path],
      {
        cwd: homedir(),
        detached: true,
        stdio: ["ignore", log, log],
        env: environment(LINE_VARIABLE),
        windowsHide: true,
      },
    );
    child.on("error", (error) => {
      // A waiter that does not start leaves the request pending for the next wake or sweep.
      appendFileSync(logPath(dir), `the waiter did not start: ${error}\n`);
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

/**
 * Ask for a tick of the machine-file repository at `path` soon, saying who
 * asks and why (`reason`, which the waiter's log names): when it can start,
 * when idle and no sooner than a minute after the last start; or why the
 * request could not be recorded.
 */
export function wakeTick(
  path: string,
  reason: string,
  requester: string = WAKE_STARTER,
): Outcome<"now" | "soon", "failed"> {
  const dir = tickWakeDir(path);
  return attempt("failed", "the wake did not record", () => {
    const requested = requestWake(dir, undefined, reason, requester);
    if (requested.startWaiter) startWaiter(path, dir);
    return requested.when;
  });
}

/** The requester a wake the tick could not reconcile names: the tick asking for its own retry, not a command or a person. */
const RETRY_REQUESTER = "wake:retry";

/**
 * Record again the wake for `pull` of the repository at `path`, which a `jig
 * send` named and this tick could not read, without starting a waiter: the
 * waiter running this tick takes the request on its next turn, so the pull
 * request is read by a woken tick instead of waiting for a listing to catch
 * up. `null` once recorded, or why it was not.
 */
function retainWakePull(
  path: string,
  slug: string,
  pull: number,
): Outcome<null, "failed"> {
  return attempt("failed", "the wake was not kept", () => {
    requestWake(
      tickWakeDir(path),
      undefined,
      `send: retry drive@${slug}#${pull}`,
      RETRY_REQUESTER,
    );
    return null;
  });
}

/**
 * Keep the wake of every pull request of the repository `repo` that `pulls`
 * names and this tick could not read, so the waiter running it tries them
 * again as a woken tick. A request that cannot be recorded is logged: what the
 * wake asked to be read is still on the forge for the next tick to find.
 */
function retainWakePulls(
  repo: { path: string; slug: string },
  pulls: readonly WakePull[],
): void {
  const name = repo.slug.toLowerCase();
  for (const one of pulls) {
    if (one.repository !== name) continue;
    const kept = retainWakePull(repo.path, repo.slug, one.pull);
    if (!kept.ok)
      log.warn(
        "the wake for a pull request this tick could not read was not kept",
        {
          repository: repo.slug,
          pull: one.pull,
          reason: kept.failure.reason,
        },
      );
  }
}

type ObservedDrive = {
  number: number;
  class: string;
  readFailed?: true;
};

type OpenedWakeRepo = {
  opened: { repo: { path: string; slug: string } };
  observation: {
    drives?: readonly ObservedDrive[];
    forge: {
      ok: boolean;
      openReadable: boolean;
      drives: readonly ObservedDrive[];
      disputed: ReadonlySet<number>;
    };
  };
};

type ObservedWakeEntry = OpenedWakeRepo | { report: { slug?: string | null } };

/** The observation shape the wake-retention boundary reads after a tick's observe phase. */
export interface ObservedWakeRepo {
  readonly observed: ReadonlyMap<string, ObservedWakeEntry>;
  readonly busy: ReadonlyMap<string, string>;
}

/** The act-phase outcome `retainUnobservedWakePulls` reads after a tick's act phase. */
export interface ActedWakeOutcome {
  /** The act phase threw before closing. */
  actFailed?: boolean;
  /** The receipt written by `actAndClose`, used to check tick/repo/stage defects and withheld apply. */
  receipt?: {
    completed: boolean;
    defect?: unknown;
    applyWithheld?: string;
    repos: readonly {
      path: string;
      defect?: unknown;
      stageDefects?: readonly { stage?: string }[];
    }[];
  };
  /** Pull requests (`owner/name#number`, lowercase repo) whose act-phase fresh read failed. */
  actReadFailed?: ReadonlySet<string> | undefined;
}

function driveReadFailed(
  drives: readonly ObservedDrive[] | undefined,
  pull: number,
): boolean {
  const drive = drives?.find((d) => d.number === pull);
  return (
    drive !== undefined &&
    drive.class === "unplaced" &&
    drive.readFailed === true
  );
}

function repoActFailed(
  report: NonNullable<ActedWakeOutcome["receipt"]>["repos"][number] | undefined,
): boolean {
  return (
    report?.defect !== undefined ||
    (report?.stageDefects !== undefined && report.stageDefects.length > 0)
  );
}

function wakePullUnread(
  one: WakePull,
  entry: OpenedWakeRepo,
  actReadFailed: ReadonlySet<string> | undefined,
): boolean {
  const { forge, drives } = entry.observation;
  return (
    forge.disputed.has(one.pull) ||
    driveReadFailed(forge.drives, one.pull) ||
    driveReadFailed(drives, one.pull) ||
    actReadFailed?.has(`${one.repository}#${one.pull}`) === true
  );
}

function retainOpenedWakePulls(
  entry: OpenedWakeRepo,
  pulls: readonly WakePull[],
  failedAct: boolean,
  actReadFailed: ReadonlySet<string> | undefined,
): void {
  const { repo } = entry.opened;
  const { forge } = entry.observation;
  const name = repo.slug.toLowerCase();
  const repoPulls = pulls.filter((one) => one.repository === name);
  if (repoPulls.length === 0) return;
  if (failedAct || !forge.openReadable || !forge.ok) {
    retainWakePulls(repo, repoPulls);
    return;
  }
  const unread = repoPulls.filter((one) =>
    wakePullUnread(one, entry, actReadFailed),
  );
  if (unread.length > 0) retainWakePulls(repo, unread);
}

function retainUnopenedWakePulls(
  path: string,
  entry: ObservedWakeEntry | undefined,
  pulls: readonly WakePull[],
  singlePath: boolean,
): void {
  const reportSlug =
    entry !== undefined && "report" in entry ? entry.report.slug : undefined;
  const slug =
    reportSlug ?? repoOfName(process.env.GH_REPO) ?? originRepo(path);
  if (slug !== null) retainWakePulls({ path, slug }, pulls);
  else if (singlePath)
    for (const one of pulls)
      retainWakePulls({ path, slug: one.repository }, [one]);
}

function tickActFailed(acted: ActedWakeOutcome | undefined): boolean {
  if (acted === undefined) return false;
  if (acted.actFailed === true) return true;
  const { receipt } = acted;
  if (receipt === undefined) return false;
  return (
    !receipt.completed ||
    receipt.defect !== undefined ||
    receipt.applyWithheld !== undefined
  );
}

/**
 * Keep every wake pull in `pulls` whose repository did not open, whose
 * required forge observation failed, or whose act phase or launch-time fresh
 * read failed this tick, so the waiter running this non-busy tick tries it
 * again as a woken tick instead of consuming the pull-specific wake.
 *
 * Called only on non-busy tick exits (`shared/wake.ts` already keeps the
 * taken requests when a tick exits busy).
 */
export function retainUnobservedWakePulls(
  paths: readonly string[],
  observe: ObservedWakeRepo | null,
  pulls: readonly WakePull[],
  acted?: ActedWakeOutcome,
): void {
  if (pulls.length === 0) return;
  const uniquePaths = [...new Set(paths)];
  const wholeActFailed = tickActFailed(acted);
  const reports = new Map(
    (acted?.receipt?.repos ?? []).map((report) => [report.path, report]),
  );
  for (const path of uniquePaths) {
    const entry = observe?.observed.get(path);
    const opened =
      observe !== null &&
      !observe.busy.has(path) &&
      entry !== undefined &&
      "opened" in entry
        ? entry
        : null;
    if (opened !== null)
      retainOpenedWakePulls(
        opened,
        pulls,
        wholeActFailed || repoActFailed(reports.get(path)),
        acted?.actReadFailed,
      );
    else retainUnopenedWakePulls(path, entry, pulls, uniquePaths.length === 1);
  }
}

/**
 * Ask for a tick of the machine-file repository at `path`, as `wakeTick`
 * does, and when no live waiter holds the wake be its waiter in this
 * process, returning once it ends: for a caller a scheduler runs, which ends
 * every process a job leaves behind (systemd stops the job's whole control
 * group), so a detached waiter would not outlive it. `elsewhere` when another
 * waiter takes the request; otherwise how the waiter ended. The ticks this
 * waiter runs name `by` as what started them: the requester, as a wake
 * records no requester of its own.
 */
export async function wakeTickHere(
  path: string,
  reason: string,
  by: string = WAKE_STARTER,
): Promise<Outcome<WaitEnd, "failed">> {
  const requested = requestTickHere(path, reason, by);
  return requested.ok ? requested.value() : requested;
}

/** Record a wake here, then let its caller run any waiter after releasing its own lock. */
export function requestTickHere(
  path: string,
  reason: string,
  by: string,
): Outcome<() => Promise<Outcome<WaitEnd, "failed">>, "failed"> {
  const dir = tickWakeDir(path);
  const requested = attempt("failed", "the wake did not record", () =>
    requestWake(dir, undefined, reason, by),
  );
  if (!requested.ok) return requested;
  return ok(async () => {
    if (!requested.value.startWaiter) return ok("elsewhere");
    try {
      return ok(await waiterMain(path, by));
    } catch (error) {
      const thrown = error instanceof Error ? error.message : String(error);
      return failed("failed", `the waiter did not run: ${thrown}`, error);
    }
  });
}

/** The waiter: run the repository's tick under the wake's rule, then exit. */
async function waiterMain(
  path: string,
  by: string = WAKE_STARTER,
): Promise<WaitEnd> {
  const dir = tickWakeDir(path);
  // The log keeps the last few wakes: one past its bound starts over.
  if (
    (statSync(logPath(dir), { throwIfNoEntry: false })?.size ?? 0) > LOG_BYTES
  )
    truncateSync(logPath(dir));
  const note = (line: string) =>
    appendFileSync(logPath(dir), `${currentIso()} ${line}\n`);
  let prepared: TickCall;
  const { end } = await waitAndRun(dir, {
    busy: LOCK_HELD_EXIT,
    note,
    prepare: async () => {
      const call = await tickCall(path, by);
      if (!call.ok) return call;
      prepared = call.value;
      return ok(undefined);
    },
    run: async (taken) => {
      const { argv, timeoutSec, credentials } = prepared;
      const env = woken(
        prepared.env,
        requestRequesters(dir, taken, WAKE_CAUSE),
        requestReasons(dir, taken),
      );
      if (credentials)
        return runSystemdWake({
          argv,
          env,
          timeoutSec,
          credentials,
          markerDir: dir,
        });
      const result = await run(argv, { env, cwd: homedir(), timeoutSec });
      if (result.spawnFailed)
        return failed(
          "unstarted",
          `${argv[0]} did not start: ${result.stderr}`,
        );
      // The program and the count of arguments only: a wrapper's arguments may carry a credential.
      note(
        `${JSON.stringify(argv[0])} with ${argv.length - 1} arguments exited ${result.code}\n${result.stdout}${result.stderr}`,
      );
      return ok(result.code);
    },
  });
  return end;
}

if (import.meta.main) {
  const [path] = process.argv.slice(2);
  process.exitCode =
    path === undefined ? 2 : (await waiterMain(path)) === "failed" ? 1 : 0;
}
