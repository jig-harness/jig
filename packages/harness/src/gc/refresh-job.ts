/**
 * Moves an installed `jig-gc` job to a new harness program. A release's
 * program folder is pruned later, so the job must not keep naming the old
 * one: only the program is rewritten, and the schedule, descriptions and
 * environment the install recorded stay.
 */
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { altersRuntime } from "../agent-env.ts";
import { isDefaultHome, type MachineResult } from "../path-command.ts";
import { jigHome } from "../record.ts";
import type { Outcome } from "../refusal.ts";
import { gcJobSpec } from "./job-spec.ts";
import { jobPresent, readInstalledJob } from "./scheduler/installed-job.ts";
import {
  detectScheduler,
  jobChanged,
  jobFiles,
  rewriteJob,
  type Scheduler,
  snapshotScheduler,
} from "./scheduler/scheduler.ts";

/**
 * The arguments the installed job passes to its program, in this release's
 * form and in the form the plugin wrote: a launcher, the agent tools it asks
 * (`--claude=…`, `--codex=…`), `--`, then the job's own arguments.
 */
function argumentsOf(command: readonly string[]): string[] {
  const separator = command.indexOf("--");
  const launched = command
    .slice(0, Math.max(separator, 0))
    .some((word) => /[\\/]launcher\.ts$/.test(word));
  return command.slice(launched ? separator + 1 : 1);
}

/** The environment the job keeps: what would stop the harness from starting is left out. */
const keptEnvironment = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => !altersRuntime(name)),
  );

/** Whether the job belongs to the Jig home this install wrote to; a trial install elsewhere leaves it alone. */
const sameHome = (env: Record<string, string>): boolean =>
  jigHome(env.JIG_HOME) === jigHome(process.env.JIG_HOME);

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const GC_JOB_TARGET = "jig-gc job";
const TARGET = GC_JOB_TARGET;

const result = (
  outcome: MachineResult["outcome"],
  detail: string,
): MachineResult => ({ target: TARGET, outcome, detail });

/** This machine's scheduler, or why one cannot be reached. */
type PresentScheduler =
  | { readonly ok: true; readonly value: Scheduler }
  | { readonly ok: false; readonly reason: string };

function presentScheduler(): PresentScheduler {
  const scheduler = detectScheduler();
  if (!scheduler.ok) return { ok: false, reason: scheduler.failure.reason };
  if (scheduler.value === "cron" && !Bun.which("crontab"))
    return { ok: false, reason: "crontab is not on PATH" };
  return { ok: true, value: scheduler.value };
}

/** Why a removal leaves the machine's job alone, and whether that is a failure. */
interface JobKept {
  readonly why: string;
  readonly failed: boolean;
  /** Whether a job may be there that still starts this home's program. */
  readonly mayRun: boolean;
}

/**
 * Why the removal for `home` leaves the machine's job alone: there is no
 * scheduler, the job belongs to another Jig home, or whose it is cannot be
 * read and `home` is not the user's own. `null` when this home may remove it.
 */
export async function jobNotToRemove(home: string): Promise<JobKept | null> {
  const scheduler = presentScheduler();
  if (!scheduler.ok)
    return {
      why: `no scheduler on this machine (${scheduler.reason}), so no job is removed; any entries stay in jig.yaml`,
      failed: true,
      mayRun: false,
    };
  const read = await snapshotScheduler(scheduler.value, gcJobSpec());
  const installed = read.ok ? readInstalledJob(read.value) : null;
  if (installed !== null)
    return sameHome(installed.env)
      ? null
      : {
          why: "the job belongs to another Jig home and stays",
          failed: false,
          mayRun: false,
        };
  // The user's own home removes a job nobody can read, and reports how that went.
  return isDefaultHome(home) || (read.ok && !jobPresent(read.value))
    ? null
    : {
        why: "which Jig home the job belongs to cannot be read, so it stays; remove the jig-gc job from the scheduler by hand, or run the uninstall without JIG_HOME",
        failed: true,
        mayRun: true,
      };
}

/**
 * What became of the installed job when it is moved to `program`: skipped
 * when there is no job, it belongs to another Jig home, or `program` is no
 * longer the installed harness (checked under the lock); failed with what to
 * run when the record or the job could not be read, or the job rewritten.
 */
export async function refreshGcJob(
  program: string,
  stillCurrent: () => Outcome<boolean>,
): Promise<MachineResult> {
  const again = `run ${program} gc install --yes to write it again`;
  const failure = (why: string) => result("failed", `${why}; ${again}`);
  try {
    const scheduler = presentScheduler();
    if (!scheduler.ok)
      return failure(`the scheduler cannot be checked (${scheduler.reason})`);
    return await exclusiveInstallLock(async () => {
      // An install that a newer one replaced while this waited leaves the job to it.
      const current = stillCurrent();
      if (!current.ok)
        return failure(
          `the installation record is refused (${current.reason})`,
        );
      if (!current.value)
        return result("skipped", "a newer install owns the job");
      const spec = gcJobSpec();
      const read = await snapshotScheduler(scheduler.value, spec);
      if (!read.ok)
        return failure(`the job could not be read (${read.failure.reason})`);
      const installed = readInstalledJob(read.value);
      if (installed === null)
        return jobPresent(read.value)
          ? failure("the installed job cannot be read")
          : result("skipped", "not installed");
      if (!sameHome(installed.env))
        return result("skipped", "the job belongs to another Jig home");
      if (installed.schedule === null)
        return failure("the installed job's schedule cannot be read");
      const { schedule, description, timerDescription } = installed;
      const files = jobFiles(scheduler.value, {
        command: [program, ...argumentsOf(installed.command)],
        env: keptEnvironment(installed.env),
        spec: {
          ...spec,
          schedule,
          ...(description === undefined ? {} : { description }),
          ...(timerDescription === undefined ? {} : { timerDescription }),
        },
      });
      if (!jobChanged(read.value, files))
        return result("unchanged", `the job runs ${program}`);
      const rewrote = await rewriteJob(read.value, files);
      return rewrote.ok
        ? result("refreshed", `the job runs ${program}`)
        : failure(
            `the job was not moved to this release (${rewrote.failure.reason})`,
          );
    });
  } catch (error) {
    return failure(`the job was not moved to this release (${message(error)})`);
  }
}
