/**
 * `jig dispatch install [--interval 5m] [--local-interval 30s] [--yes]
 * [--uninstall]`: the timer that runs `jig dispatch --apply` every interval,
 * on the scheduler and launcher code `jig gc install` uses (a systemd user
 * timer, a launchd job, or a crontab line), and beside it two more: the
 * change probe's, which runs `jig dispatch probe --apply` every minute
 * (`lib/change-probe.ts`) unless the machine file sets `change_probe:
 * false`, and the Linear probe's, `jig dispatch probe --service linear
 * --apply` (`lib/change-probe-linear.ts`), where it runs
 * (`lib/probe-intervals.ts`); each interval is raised to the floor the
 * probe share puts under it (`lib/probe-floor.ts`). It prints each
 * probe's configured interval, floor and installed interval, and why one
 * was raised. The local loop runs `jig dispatch local --apply`
 * every `local_loop.interval` (`local-command.ts`; `--local-interval` in
 * its place, 30 seconds when neither says) unless the file sets
 * `local_loop: false`. launchd and systemd run the loop at its interval in
 * seconds; cron has whole minutes only, so there it runs at the interval
 * rounded up to a minute that divides an hour, and the install prints that
 * beside the configured one. It prints the jobs first and writes them only
 * with `--yes`; each job finds the installed copy of the plugin at each
 * run, so a plugin update reaches it without a new install. What the tick
 * starts is the machine file's to say, so the jobs are written only when
 * there is one; a removal takes them all away.
 *
 * A launchd job keeps the variables a person added to the installed one
 * (`runtime/job-environment.ts`), and `--env NAME`, repeatable, writes the
 * named variable's value from the installing shell into every job: the way
 * a macOS host gives its scheduled tick a tracker or notification
 * credential.
 *
 * The probe and the loop each have a timer of their own rather than a
 * place in the tick's: they run at different intervals, either inside the
 * tick's job would wait out every sweep (systemd and launchd never overlap
 * two runs of one job; cron can, and there each one's holder lock keeps two
 * applying runs apart), and one that fails or hangs then never delays a
 * sweep, nor a sweep it.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ExitError, failureExit } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import { log } from "../shared/log.ts";
import { type Failure, failed, ok, type Outcome } from "../shared/outcome.ts";
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { withFileLock } from "../shared/file-lock.ts";
import { swallow } from "../shared/errors.ts";
import { isRecord } from "../shared/guards.ts";
import { decodeIdentity, isAliveSync } from "../shared/liveness.ts";
import { jobPresent } from "../runtime/installed-job.ts";
import { capturedEnvironment } from "../runtime/job-environment.ts";
import type { JobSpec } from "../runtime/job-spec.ts";
import {
  checkLauncherResolves,
  detectScheduler,
  installedScript,
  jobPreviewOutcome,
  managedEnvironment,
  restoreScheduler,
  type SchedulerSnapshot,
  snapshotScheduler,
  updateJob,
} from "../runtime/scheduler.ts";
import { probeRoot } from "./lib/change-probe.ts";
import { jiraProbeRoot } from "./lib/change-probe-jira.ts";
import { HUB_PROBE_WINDOW_MS } from "./lib/hub-probe.ts";
import { JIRA_DEFAULT_PROBE_MS } from "./lib/probe-config.ts";
import { linearProbeRoot } from "./lib/linear-scopes.ts";
import { ownerFloorLines, probeLine } from "./lib/probe-floor.ts";
import { hostProbeIntervals } from "./lib/probe-intervals.ts";
import {
  LOCAL_LOOP_DEFAULT_MS,
  localLoopOf,
  localRoot,
} from "./lib/local-loop-config.ts";
import { cronMinutes } from "../runtime/schedule-forms.ts";
import {
  type MachineConfig,
  machineConfigPath,
  MIN_TICK_DEADLINE_MS,
  tickBudgetMs,
} from "./lib/machine-config.ts";
import { currentMs } from "../shared/time.ts";
import { stateRoot } from "./receipts.ts";
import { WAKE_ATTEMPTS, WAKE_SPACING_MS } from "../shared/wake.ts";

/** `jig dispatch install`'s options, as dispatch/cli.ts parses them. */
interface InstallOptions {
  /** `--interval`, whole minutes in milliseconds; null takes the machine file's. */
  intervalMs: number | null;
  /** `--local-interval`, whole seconds in milliseconds; null or absent takes the machine file's. */
  localIntervalMs?: number | null;
  confirm: boolean;
  uninstall: boolean;
  /** `--env`, the names of the variables to capture from the installing shell. */
  env?: readonly string[];
}

/** The Orca variables the tick's job writes when the installing shell sets them. */
const ORCA_VARIABLES = ["ORCA_CLI_COMMAND", "ORCA_CLI_BIN_DIR"];

/**
 * The Orca command configuration the tick resolves at run time, kept in the
 * installed job: a timer's environment holds none of a login shell's.
 */
function orcaEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const command = env.ORCA_CLI_COMMAND?.trim();
  const dir = env.ORCA_CLI_BIN_DIR?.trim();
  return {
    ...(command ? { ORCA_CLI_COMMAND: command } : {}),
    ...(dir ? { ORCA_CLI_BIN_DIR: resolve(dir) } : {}),
  };
}

/**
 * The tick's job, every `minutes`. Its overall budget covers the workspace
 * opens one tick makes (`opens_per_tick`, and the follow-ups' own
 * `followup_opens_per_tick`) and the runtime calls around them
 * at the machine file's limits, and never less than `MIN_TICK_DEADLINE_MS`.
 */
export function dispatchJobSpec(
  minutes: number,
  machine: MachineConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
  captured: Record<string, string> = {},
): JobSpec {
  const needed = machine === null ? 0 : Math.ceil(tickBudgetMs(machine) / 1000);
  const minimum = MIN_TICK_DEADLINE_MS / 1000;
  return {
    name: "jig-dispatch",
    label: "dev.jig.dispatch",
    description: "Jig dispatcher tick",
    timerDescription: `Jig dispatcher tick every ${minutes} minutes`,
    stateRoot: stateRoot(),
    args: ["dispatch", "--apply"],
    schedule: { everyMinutes: minutes },
    deadlineSec: Math.max(minimum, needed),
    env: orcaEnvironment(env),
    managedEnv: ORCA_VARIABLES,
    ...(Object.keys(captured).length === 0 ? {} : { capturedEnv: captured }),
  };
}

/**
 * The change probe's job, every `minutes`, with its own state directory under
 * the dispatcher's, so its launcher copy and logs are its own. It waits for
 * the ticks it wakes, together, and a waiter starts up to `WAKE_ATTEMPTS`
 * runs a `WAKE_SPACING_MS` apart, so its deadline covers that many ticks'.
 * It carries the tick's Orca command configuration, so the two installed
 * jobs resolve the same Orca.
 */
function wakeJobSpec(
  machine: MachineConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
  captured: Record<string, string> = {},
  minutes = 1,
): JobSpec {
  const tick = dispatchJobSpec(1, machine, env, captured);
  return {
    name: "jig-dispatch-probe",
    label: "dev.jig.dispatch-probe",
    description: "Jig dispatcher change probe",
    timerDescription:
      minutes === 1
        ? "Jig dispatcher change probe every minute"
        : `Jig dispatcher change probe every ${minutes} minutes`,
    stateRoot: probeRoot(),
    args: ["dispatch", "probe", "--apply"],
    schedule: { everyMinutes: minutes },
    env: tick.env ?? {},
    managedEnv: ORCA_VARIABLES,
    ...(tick.capturedEnv === undefined
      ? {}
      : { capturedEnv: tick.capturedEnv }),
    ...(tick.deadlineSec === undefined
      ? {}
      : {
          deadlineSec:
            WAKE_ATTEMPTS * (tick.deadlineSec + WAKE_SPACING_MS / 1000),
        }),
  };
}

/** An enrolled probe has time for its held call before its wake waiters run. */
export function probeJobSpec(
  machine: MachineConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
  captured: Record<string, string> = {},
  minutes = 1,
): JobSpec {
  const spec = wakeJobSpec(machine, env, captured, minutes);
  if (machine?.hub !== undefined && spec.deadlineSec !== undefined)
    spec.deadlineSec += HUB_PROBE_WINDOW_MS / 1000;
  return spec;
}

/** Jira has its own timer, launcher, lock and state alongside the forge's. */
export function jiraProbeJobSpec(
  machine: MachineConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
  captured: Record<string, string> = {},
  minutes = JIRA_DEFAULT_PROBE_MS / 60_000,
): JobSpec {
  return {
    ...probeJobSpec(machine, env, captured, minutes),
    name: "jig-dispatch-probe-jira",
    label: "dev.jig.dispatch-probe-jira",
    description: "Jig dispatcher Jira change probe",
    timerDescription: `Jig dispatcher Jira change probe every ${minutes} minutes`,
    stateRoot: jiraProbeRoot(),
    args: ["dispatch", "probe", "--jira", "--apply"],
  };
}

/**
 * The Linear change probe's job, every `minutes`: an instance of the probe
 * job with its own name, state directory and interval, running
 * `jig dispatch probe --service linear --apply`, and the waiter of the
 * ticks it wakes, as the forge's is.
 */
export function linearProbeJobSpec(
  machine: MachineConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
  captured: Record<string, string> = {},
  minutes = 1,
): JobSpec {
  return {
    ...probeJobSpec(machine, env, captured, minutes),
    name: "jig-dispatch-probe-linear",
    label: "dev.jig.dispatch-probe-linear",
    description: "Jig dispatcher Linear change probe",
    timerDescription:
      minutes === 1
        ? "Jig dispatcher Linear change probe every minute"
        : `Jig dispatcher Linear change probe every ${minutes} minutes`,
    stateRoot: linearProbeRoot(),
    args: ["dispatch", "probe", "--service", "linear", "--apply"],
  };
}

/**
 * The local loop's job, every `seconds`, with its own state directory under
 * the dispatcher's, its launcher copy and logs its own. Under its timer the
 * loop waits for the ticks it wakes, as the probe does, so it takes the
 * wake waiter's deadline and the tick's Orca command configuration.
 */
export function localJobSpec(
  seconds: number = LOCAL_LOOP_DEFAULT_MS / 1000,
  machine: MachineConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
  captured: Record<string, string> = {},
): JobSpec {
  const probe = wakeJobSpec(machine, env, captured);
  return {
    ...probe,
    name: "jig-dispatch-local",
    label: "dev.jig.dispatch-local",
    description: "Jig dispatcher local loop",
    timerDescription: `Jig dispatcher local loop every ${seconds} seconds`,
    stateRoot: localRoot(),
    args: ["dispatch", "local", "--apply"],
    schedule: { everySeconds: seconds },
  };
}

/**
 * What an install says of the loop's interval on `scheduler`: on cron, the
 * whole minutes it installed beside the interval configured; `null` where
 * the scheduler runs the interval as configured.
 */
export function localIntervalNote(
  scheduler: string,
  configuredMs: number,
): string | null {
  if (scheduler !== "cron") return null;
  const minutes = cronMinutes(configuredMs / 1000);
  return `The local loop is installed every ${minutes} minute${minutes === 1 ? "" : "s"} on cron, which has whole minutes only; its configured interval is ${configuredMs / 1000}s.`;
}

/** One job an install writes or removes. */
interface JobChange {
  spec: JobSpec;
  remove: boolean;
}

/**
 * Write or remove each job in turn, and what was done; a failure puts every
 * job back as the snapshots taken first had it, and says so. A scheduler
 * whose jobs cannot be read changes nothing.
 */
async function updateJobs(
  changes: readonly JobChange[],
): Promise<Outcome<string[], "not-written" | "unsupported" | "unreadable">> {
  const scheduler = detectScheduler();
  if (!scheduler.ok) return scheduler;
  const previous: SchedulerSnapshot[] = [];
  for (const change of changes) {
    const snapshot = await snapshotScheduler(scheduler.value, change.spec, {
      removal: change.remove,
    });
    if (!snapshot.ok) return snapshot;
    previous.push(snapshot.value);
  }
  const written: string[] = [];
  for (const [i, change] of changes.entries()) {
    // A job that is not there needs no removal.
    if (change.remove && !jobPresent(previous[i] as SchedulerSnapshot))
      continue;
    const job = await updateJob(change.spec, change.remove);
    if (!job.ok) return restoreAll(previous, job.failure);
    written.push(
      `Scheduler ${change.remove ? "removed" : "updated"}: ${job.value}`,
    );
  }
  return ok(written);
}

/** Every job put back as `previous` saw it after `failure`, and whether each was. */
async function restoreAll(
  previous: SchedulerSnapshot[],
  failure: Failure,
): Promise<{ ok: false; failure: Failure<"not-written"> }> {
  // Every job is put back on its own: one that will not restore does not stop the rest.
  const unrestored: string[] = [];
  for (const snapshot of previous.reverse()) {
    const restored = await restoreScheduler(snapshot);
    if (!restored.ok) unrestored.push(restored.failure.reason);
  }
  return failed(
    "not-written",
    unrestored.length === 0
      ? `${failure.reason}; the previous scheduler jobs are restored`
      : `${failure.reason}; some scheduler jobs could not be restored: ${unrestored.join("; ")}`,
    failure.cause,
  );
}

/**
 * The timer's interval in minutes: `--interval` (`override`), else the machine
 * file's, else five; whole minutes, or a usage error (exit 2).
 */
function intervalMinutes(
  override: number | null,
  machine: MachineConfig | null,
): number {
  if (override !== null && override % 60_000 !== 0)
    throw new ExitError(
      USAGE_EXIT,
      `the interval must be whole minutes; --interval is ${override / 1000}s`,
    );
  const ms = override ?? machine?.intervalMs ?? 5 * 60_000;
  if (ms % 60_000 !== 0)
    throw new ExitError(
      USAGE_EXIT,
      `the interval must be whole minutes; the machine file's interval is ${ms / 1000}s`,
    );
  return ms / 60_000;
}

/**
 * The values `--env` names, from the installing shell; a usage error (exit
 * 2) before anything is written when a name cannot be captured, the job is
 * being removed, or this machine's scheduler is not launchd.
 */
function capturedFor(options: InstallOptions): Record<string, string> {
  const names = [...new Set(options.env ?? [])];
  if (names.length === 0) return {};
  if (options.uninstall)
    throw new ExitError(USAGE_EXIT, "--env has nothing to write on a removal");
  const captured = capturedEnvironment(
    names,
    process.env,
    managedEnvironment(dispatchJobSpec(5)),
  );
  if (!captured.ok) throw new ExitError(USAGE_EXIT, captured.failure.reason);
  const scheduler = detectScheduler();
  if (scheduler.ok && scheduler.value !== "launchd")
    throw new ExitError(
      USAGE_EXIT,
      `--env writes into a macOS launchd job; this machine's scheduler is ${scheduler.value}. On systemd, set the variable in a drop-in for jig-dispatch.service, which a reinstall keeps (CONFIGURATION.md, the scheduled tick's environment)`,
    );
  return captured.value;
}

/** Each probe an install writes, with its interval, and why the last run's cost did not read: none on a removal or without a machine file. */
function installedProbes(
  machine: MachineConfig | null,
  uninstall: boolean,
): ReturnType<typeof hostProbeIntervals> {
  return machine === null || uninstall
    ? { intervals: [], unread: null }
    : hostProbeIntervals(machine, undefined, true);
}

/** The local loop's job: at `--local-interval`, else the machine file's; removed with the rest, or when the file sets `local_loop: false`. */
function localChange(
  options: InstallOptions,
  machine: MachineConfig | null,
  captured: Record<string, string>,
): JobChange {
  const loop = localLoopOf(machine);
  const ms = options.localIntervalMs ?? loop.intervalMs;
  return {
    spec: localJobSpec(ms / 1000, machine, process.env, captured),
    remove: options.uninstall || !loop.enabled,
  };
}

/** The cron note for the loop's job an install writes; `null` for a removal or another scheduler. */
function localNote(change: JobChange): string | null {
  const scheduler = detectScheduler();
  if (
    change.remove ||
    !scheduler.ok ||
    !("everySeconds" in change.spec.schedule)
  )
    return null;
  return localIntervalNote(
    scheduler.value,
    change.spec.schedule.everySeconds * 1000,
  );
}

/** The job an earlier release's `jig dispatch dashboard --install` wrote; no command runs it any more. */
export function retiredDashboardJobSpec(): JobSpec {
  return {
    name: "jig-dispatch-dashboard",
    label: "dev.jig.dispatch-dashboard",
    description: "Jig read-only dashboard reader",
    timerDescription: "Retry the dashboard reader every minute",
    stateRoot: retiredReaderRoot(),
    args: ["dispatch", "dashboard", "--scheduled"],
    schedule: { everyMinutes: 1, afterExit: true },
    deadlineSec: 86400,
  };
}

/**
 * The removal of the retired dashboard job, written with every install and
 * removal: `updateJobs` leaves a job that is not there alone, so a host
 * that never had one changes nothing, and a preview does not list it.
 */
function retiredDashboardChange(): JobChange {
  return { spec: retiredDashboardJobSpec(), remove: true };
}

/** Where an earlier release's dashboard reader kept its marker and access file. */
function retiredReaderRoot(): string {
  return join(stateRoot(), "dashboard");
}

/**
 * Whether an earlier release's access record names a reader whose process is
 * confirmed dead: false for a record that cannot be read, a record without a
 * readable identity and a reader whose liveness cannot be established, so the
 * caller keeps failing closed.
 */
function deadReaderRecorded(access: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(access, "utf8"));
  } catch (error) {
    swallow(error, "the retired reader's access record is unreadable");
    return false;
  }
  if (!isRecord(parsed)) return false;
  const identity = decodeIdentity(parsed.identity);
  if (identity === null) return false;
  const verdict = isAliveSync(identity);
  return verdict.ok && verdict.value.state === "dead";
}

/**
 * Stop a dashboard reader an earlier release left running: its install
 * marker (`enabled`) is what the reader polls to keep serving, so removing
 * it makes the reader exit, and it removes its access file (`access.json`)
 * as it stops. Holds the reader's own lock while it checks, so a tick that
 * read the marker before it was removed cannot write its access file after
 * the check; an access file whose recorded reader is confirmed dead is
 * removed as stale. Waits up to `waitMs` for that; false, with what to
 * inspect on standard error, when the reader is still there or its liveness
 * cannot be established. A reader directory is checked under the reader's
 * lock even when neither file is there, since a tick that already read the
 * marker may still be starting; only a missing reader directory is true
 * without waiting.
 */
export async function retireDashboardReader(
  root: string = retiredReaderRoot(),
  waitMs = 10_000,
): Promise<boolean> {
  const access = join(root, "access.json");
  if (!existsSync(root)) return true;
  const deadline = currentMs() + waitMs;
  rmSync(join(root, "enabled"), { force: true });
  const locked = await withFileLock(
    root,
    async () => {
      while (existsSync(access) && currentMs() < deadline) {
        if (deadReaderRecorded(access)) {
          rmSync(access, { force: true });
          return true;
        }
        await Bun.sleep(100);
      }
      return !existsSync(join(root, "enabled")) && !existsSync(access);
    },
    { root, name: "reader", waitMs: Math.max(0, deadline - currentMs()) },
  );
  if (locked?.value === true) return true;
  log.error(
    `The dashboard job is removed but its reader has not stopped; stop the process named in ${access}`,
  );
  return false;
}

/** Print each job's preview, the probes' floors and the loop's cron note; false when a preview could not be built. */
function printPreviews(
  changes: JobChange[],
  probes: ReturnType<typeof installedProbes>,
): boolean {
  for (const change of changes) {
    const preview = jobPreviewOutcome(change.spec, change.remove);
    if (!preview.ok) {
      console.error(preview.failure.reason);
      return false;
    }
    console.log(preview.value);
  }
  for (const probe of probes.intervals) {
    console.log(
      `${probeLine(probe, true)}${probes.unread === null ? "" : `; the last run's cost could not be read (${probes.unread}), so the floor is the estimate's`}`,
    );
    for (const line of ownerFloorLines(probe)) console.log(line);
  }
  const note = localNote(changes.at(-1) as JobChange);
  if (note !== null) console.log(note);
  return true;
}

export async function installDispatch(
  options: InstallOptions,
  script: string,
  machine: MachineConfig | null,
): Promise<number> {
  if (options.intervalMs !== null) intervalMinutes(options.intervalMs, null);
  const captured = capturedFor(options);
  if (machine === null && !options.uninstall)
    throw new ExitError(
      USAGE_EXIT,
      `the dispatch timer needs the machine file ${machineConfigPath()} first: it runs --apply, and that file says what it may start`,
    );
  const probes = installedProbes(machine, options.uninstall);
  const forge = probes.intervals.find((p) => p.service === "forge");
  const jira = probes.intervals.find((p) => p.service === "jira");
  const linear = probes.intervals.find((p) => p.service === "linear");
  const retired = retiredDashboardChange();
  const changes: JobChange[] = [
    {
      spec: dispatchJobSpec(
        intervalMinutes(options.intervalMs, machine),
        machine,
        process.env,
        captured,
      ),
      remove: options.uninstall,
    },
    {
      spec: probeJobSpec(machine, process.env, captured, forge?.minutes),
      remove: options.uninstall || forge === undefined,
    },
    {
      spec: jiraProbeJobSpec(machine, process.env, captured, jira?.minutes),
      remove: options.uninstall || jira === undefined,
    },
    {
      spec: linearProbeJobSpec(machine, process.env, captured, linear?.minutes),
      remove: options.uninstall || linear === undefined,
    },
    retired,
    localChange(options, machine, captured),
  ];
  if (
    !printPreviews(
      changes.filter((change) => change !== retired),
      probes,
    )
  )
    return 1;
  console.log(
    "A dashboard job an earlier release installed is removed too, where this host has one.",
  );
  if (!options.confirm) {
    console.log("Preview only. Repeat with --yes to write the jobs.");
    return 0;
  }
  if (!installedScript(script)) {
    log.error(
      "Scheduler installation requires the installed plugin copy, outside every worktree",
    );
    return 1;
  }
  if (!options.uninstall) {
    const resolves = await checkLauncherResolves();
    if (!resolves.ok) return failureExit(resolves.failure);
  }
  return exclusiveInstallLock(async () => {
    const updated = await updateJobs(changes);
    if (!updated.ok) return failureExit(updated.failure);
    for (const line of updated.value) console.log(line);
    return (await retireDashboardReader()) ? 0 : 1;
  });
}
