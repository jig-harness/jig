/**
 * Moves an installed `jig-gc` job to a new harness program. A release's
 * program folder is pruned later, so the job must not keep naming the old
 * one: only the program is rewritten, and the schedule, descriptions and
 * environment the install recorded stay.
 */
import { exclusiveInstallLock } from "../../../../plugin/shared/gc-lock.ts";
import { altersRuntime } from "../agent-env.ts";
import { jigHome } from "../record.ts";
import { gcJobSpec } from "./job-spec.ts";
import { jobPresent, readInstalledJob } from "./scheduler/installed-job.ts";
import {
  detectScheduler,
  jobChanged,
  jobFiles,
  rewriteJob,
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

/**
 * `null` when there is no job, it already runs `program` or `program` is no
 * longer the installed harness (checked under the lock); otherwise the
 * note for standard error: the job could not be rewritten, and what to run.
 */
export async function refreshGcJob(
  program: string,
  stillCurrent: () => boolean,
): Promise<string | null> {
  const again = `run ${program} gc install --yes to write it again`;
  try {
    const scheduler = detectScheduler();
    // With no scheduler program there is no job to move.
    if (!scheduler.ok || (scheduler.value === "cron" && !Bun.which("crontab")))
      return null;
    return await exclusiveInstallLock(async () => {
      // An install that a newer one replaced while this waited leaves the job to it.
      if (!stillCurrent()) return null;
      const spec = gcJobSpec();
      const read = await snapshotScheduler(scheduler.value, spec);
      if (!read.ok)
        return `jig: the jig-gc job could not be read (${read.failure.reason}); ${again}\n`;
      const installed = readInstalledJob(read.value);
      if (installed === null)
        return jobPresent(read.value)
          ? `jig: the installed jig-gc job cannot be read; ${again}\n`
          : null;
      if (!sameHome(installed.env)) return null;
      if (installed.schedule === null)
        return `jig: the installed jig-gc job's schedule cannot be read; ${again}\n`;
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
      if (!jobChanged(read.value, files)) return null;
      const rewrote = await rewriteJob(read.value, files);
      return rewrote.ok
        ? null
        : `jig: the jig-gc job was not moved to this release (${rewrote.failure.reason}); ${again}\n`;
    });
  } catch (error) {
    return `jig: the jig-gc job was not moved to this release (${message(error)}); ${again}\n`;
  }
}
