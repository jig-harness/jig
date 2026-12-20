/**
 * Moves an installed `jig-gc` job to a new harness program. A release's
 * program folder is pruned later, so the job must not keep naming the old
 * one: only the program is rewritten, and the schedule, descriptions and
 * environment the install recorded stay.
 */
import { exclusiveInstallLock } from "../../../../plugin/shared/gc-lock.ts";
import { gcJobSpec } from "./job-spec.ts";
import { jobPresent, readInstalledJob } from "./scheduler/installed-job.ts";
import {
  detectScheduler,
  jobChanged,
  jobFiles,
  rewriteJob,
  snapshotScheduler,
} from "./scheduler/scheduler.ts";

/** The arguments the installed job passes to its program, in this release's form and in the launcher form earlier releases wrote. */
function argumentsOf(command: readonly string[]): string[] {
  const separator = command.indexOf("--");
  return separator > 0 && /launcher\.ts$/.test(command[separator - 1] ?? "")
    ? command.slice(separator + 1)
    : command.slice(1);
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * `null` when there is no job or it already runs `program`; otherwise the
 * note for standard error: the job could not be rewritten, and what to run.
 */
export async function refreshGcJob(program: string): Promise<string | null> {
  const again = "run jig gc install --yes to write it again";
  try {
    const scheduler = detectScheduler();
    if (!scheduler.ok) return null;
    return await exclusiveInstallLock(async () => {
      const spec = gcJobSpec();
      const read = await snapshotScheduler(scheduler.value, spec);
      if (!read.ok)
        return `jig: the jig-gc job could not be read (${read.failure.reason}); ${again}\n`;
      const installed = readInstalledJob(read.value);
      if (installed === null)
        return jobPresent(read.value)
          ? `jig: the installed jig-gc job cannot be read; ${again}\n`
          : null;
      if (installed.schedule === null)
        return `jig: the installed jig-gc job's schedule cannot be read; ${again}\n`;
      const { schedule, description, timerDescription } = installed;
      const files = jobFiles(scheduler.value, {
        command: [program, ...argumentsOf(installed.command)],
        env: installed.env,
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
