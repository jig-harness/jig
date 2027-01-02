// Scope: host-level scheduled timer units (`jig-clients.service` and
// `jig-clients.timer` on systemd, launchd plist on macOS, cron fallback)
// using the harness's shared scheduler module, plus upgrade refresh so
// `jig upgrade` keeps the timer pointing at the current installed harness.
import { join } from "node:path";
import { altersRuntime } from "../agent-env.ts";
import { jobPresent, readInstalledJob } from "../gc/scheduler/installed-job.ts";
import type { JobSpec } from "../gc/scheduler/job-spec.ts";
import {
  type ComponentStatus,
  scheduledStatus,
} from "../gc/scheduler/job-status.ts";
import {
  detectScheduler,
  jobChanged,
  jobFiles,
  jobPreviewOutcome,
  restoreScheduler,
  rewriteJob,
  snapshotScheduler,
  updateJob,
} from "../gc/scheduler/scheduler.ts";
import { isDefaultHome, type MachineResult } from "../path-command.ts";
import { jigHome } from "../record.ts";
import { ok, type Outcome, refuse } from "../refusal.ts";
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { clientsDir, DEFAULT_PRUNE_DAYS } from "./types.ts";

export const CLIENTS_JOB_TARGET = "jig-clients job";

export interface ClientsJobOptions {
  readonly home: string;
  readonly hour?: number | undefined;
  readonly everyMinutes?: number | undefined;
  readonly pruneDays?: number | undefined;
}

/** The scheduled host job specification for periodic agent client updates. */
export function clientsJobSpec(options: ClientsJobOptions): JobSpec {
  const schedule: JobSpec["schedule"] =
    options.everyMinutes !== undefined
      ? { everyMinutes: options.everyMinutes, afterExit: true }
      : { hour: options.hour ?? 3 };
  const pruneDays = options.pruneDays ?? DEFAULT_PRUNE_DAYS;
  return {
    name: "jig-clients",
    label: "dev.jig.clients",
    description: "Jig agent client update check",
    timerDescription: "Periodic Jig agent client update check",
    stateRoot: join(clientsDir(options.home), "scheduler"),
    args: [
      "clients",
      "update",
      "--scheduled",
      "--prune-days",
      String(pruneDays),
    ],
    schedule,
  };
}

/** Previews (or with `confirm`, installs/removes) the host `jig-clients` timer units. */
export async function manageClientsTimer(options: {
  readonly home: string;
  readonly program: string;
  readonly hour?: number | undefined;
  readonly everyMinutes?: number | undefined;
  readonly pruneDays?: number | undefined;
  readonly remove: boolean;
  readonly confirm: boolean;
}): Promise<Outcome<string>> {
  const spec = clientsJobSpec({
    home: options.home,
    hour: options.hour,
    everyMinutes: options.everyMinutes,
    pruneDays: options.pruneDays,
  });
  const preview = jobPreviewOutcome(spec, options.program, options.remove);
  if (!preview.ok)
    return refuse("dependency-unavailable", preview.failure.reason);
  if (!options.confirm)
    return ok(
      `${preview.value}\nPreview only. Repeat with --yes to apply the scheduler change.`,
    );

  return exclusiveInstallLock(async () => {
    const scheduler = detectScheduler();
    if (!scheduler.ok)
      return refuse("dependency-unavailable", scheduler.failure.reason);
    const before = await snapshotScheduler(scheduler.value, spec, {
      removal: options.remove,
    });
    if (!before.ok)
      return refuse("dependency-unavailable", before.failure.reason);
    const updated = await updateJob(spec, options.program, options.remove);
    if (!updated.ok) {
      const restored = await restoreScheduler(before.value);
      const note = restored.ok
        ? "previous scheduler state restored"
        : `rollback failed: ${restored.failure.reason}`;
      return refuse(
        "dependency-unavailable",
        `${updated.failure.reason}; ${note}`,
      );
    }
    return ok(
      `Scheduler ${options.remove ? "removed" : "updated"}: ${updated.value}`,
    );
  });
}

/**
 * Removes the job when it belongs to `home`. `undefined`: there is none, or it
 * stays because another Jig home has it.
 */
export async function removeClientsJob(
  home: string,
  confirm: boolean,
): Promise<Outcome<string | undefined>> {
  const scheduler = detectScheduler();
  if (!scheduler.ok) return ok(undefined);
  const read = await snapshotScheduler(
    scheduler.value,
    clientsJobSpec({ home }),
    { removal: true },
  );
  if (!read.ok) return refuse("dependency-unavailable", read.failure.reason);
  const installed = readInstalledJob(read.value);
  if (
    installed === null
      ? !jobPresent(read.value) || !isDefaultHome(home)
      : !sameHome(installed.env, home)
  )
    return ok(undefined);
  return manageClientsTimer({ home, program: "", remove: true, confirm });
}

/** Status of the host `jig-clients` timer job. */
export function clientsTimerStatus(home: string): Promise<ComponentStatus> {
  return scheduledStatus("clients", clientsJobSpec({ home }), null);
}

const sameHome = (env: Record<string, string>, home: string): boolean =>
  jigHome(env.JIG_HOME) === jigHome(home);

const keptEnvironment = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => !altersRuntime(name)),
  );

/** Refreshes an installed `jig-clients` job to point at the newly upgraded harness binary. */
export async function refreshClientsJob(
  home: string,
  program: string,
  stillCurrent: () => Outcome<boolean>,
): Promise<MachineResult> {
  const result = (
    outcome: MachineResult["outcome"],
    detail: string,
  ): MachineResult => ({ target: CLIENTS_JOB_TARGET, outcome, detail });
  const scheduler = detectScheduler();
  if (!scheduler.ok) return result("skipped", scheduler.failure.reason);
  try {
    return await exclusiveInstallLock(async () => {
      const current = stillCurrent();
      if (!current.ok) return result("failed", current.reason);
      if (!current.value) return result("skipped", "a newer install owns it");
      const spec = clientsJobSpec({ home });
      const snap = await snapshotScheduler(scheduler.value, spec);
      if (!snap.ok) return result("failed", snap.failure.reason);
      const installed = readInstalledJob(snap.value);
      if (installed === null)
        return jobPresent(snap.value)
          ? result("failed", "the installed jig-clients job cannot be read")
          : result("skipped", "not installed");
      if (!sameHome(installed.env, home))
        return result("skipped", "the job belongs to another Jig home");
      if (installed.schedule === null)
        return result("failed", "the installed job's schedule cannot be read");
      const files = jobFiles(scheduler.value, {
        command: [program, ...installed.command.slice(1)],
        env: keptEnvironment(installed.env),
        spec: {
          ...spec,
          schedule: installed.schedule,
          ...(installed.description === undefined
            ? {}
            : { description: installed.description }),
          ...(installed.timerDescription === undefined
            ? {}
            : { timerDescription: installed.timerDescription }),
        },
      });
      if (!jobChanged(snap.value, files))
        return result("unchanged", `the job runs ${program}`);
      const rewrote = await rewriteJob(snap.value, files);
      return rewrote.ok
        ? result("refreshed", `the job runs ${program}`)
        : result("failed", rewrote.failure.reason);
    });
  } catch (error) {
    return result(
      "failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}
