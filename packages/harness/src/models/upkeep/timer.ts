// Scope: the optional daily local job. Call the installed Jig launcher so
// upgrading the harness does not strand a timer on an older executable.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  jobPresent,
  readInstalledJob,
} from "../../gc/scheduler/installed-job.ts";
import type { JobSpec } from "../../gc/scheduler/job-spec.ts";
import {
  detectScheduler,
  jobPreviewOutcome,
  restoreScheduler,
  snapshotScheduler,
  updateJob,
} from "../../gc/scheduler/scheduler.ts";
import { checkCommandPath, commandPath } from "../../path-command.ts";
import { errorName, ok, type Outcome, refuse } from "../../refusal.ts";
import { exclusiveInstallLock } from "../../shared/gc-lock.ts";
import { modelUpkeepDir } from "./records.ts";

export function modelJobSpec(home: string, runnersFile?: string): JobSpec {
  const root = resolve(home);
  return {
    name: "jig-model-check",
    label: "dev.jig.model-check",
    description: "Jig publisher model check",
    timerDescription: "Daily Jig publisher model check",
    stateRoot: join(modelUpkeepDir(root), "scheduler"),
    args: [
      "model-check",
      ...(runnersFile === undefined
        ? []
        : ["--runner-settings", resolve(runnersFile)]),
    ],
    env: { JIG_HOME: root },
    schedule: { hour: 4 },
  };
}

export async function manageModelTimer(
  home: string,
  runnersFile: string | undefined,
  remove: boolean,
  confirm: boolean,
): Promise<Outcome<string>> {
  const program = commandPath();
  const spec = modelJobSpec(home, runnersFile);
  if (!confirm) {
    const preview = jobPreviewOutcome(spec, program, remove);
    return preview.ok
      ? ok(
          `${preview.value}\nPreview only. Repeat with --yes to apply the scheduler change.`,
        )
      : refuse("dependency-unavailable", preview.failure.reason);
  }

  try {
    return await exclusiveInstallLock(async () => {
      if (!remove) {
        const command = checkCommandPath(home);
        if (!command.ok) return command;
        if (!existsSync(program))
          return refuse(
            "dependency-unavailable",
            "install the Jig command before installing its daily timer",
          );
      }
      const scheduler = detectScheduler();
      if (!scheduler.ok)
        return refuse("dependency-unavailable", scheduler.failure.reason);
      const before = await snapshotScheduler(scheduler.value, spec, {
        removal: remove,
      });
      if (!before.ok)
        return refuse("dependency-unavailable", before.failure.reason);
      if (jobPresent(before.value)) {
        const installed = readInstalledJob(before.value);
        if (!installed || installed.env.JIG_HOME !== spec.env?.JIG_HOME)
          return refuse(
            "dependency-unavailable",
            "the existing model check job could not be tied to this Jig home",
          );
      }
      const updated = await updateJob(spec, program, remove);
      if (updated.ok) return ok(updated.value);
      const restored = await restoreScheduler(before.value);
      return refuse(
        "dependency-unavailable",
        restored.ok
          ? updated.failure.reason
          : `${updated.failure.reason}\nScheduler restoration failed: ${restored.failure.reason}`,
      );
    });
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot update the model check schedule (${errorName(error)})`,
    );
  }
}
