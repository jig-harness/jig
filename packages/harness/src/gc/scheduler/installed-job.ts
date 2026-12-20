/**
 * What an installed job holds, read back from the scheduler's own text (the
 * forms `jobFiles` in `scheduler.ts` writes): the command it runs, the
 * environment it runs with, its schedule and, on systemd, its descriptions;
 * and what the `jig` command's script runs. Installing a harness release
 * rewrites a job from these (`refresh-job.ts`), so a new release changes only
 * the form it writes and never what the install recorded, and `jig gc doctor`
 * checks the program a job names.
 */
import { shellWords } from "../../../../../plugin/shared/shell-words.ts";
import { parseLaunchdEnvironment, unxml } from "./job-environment.ts";
import type { JobSpec } from "./job-spec.ts";
import { installedSchedule } from "./job-status.ts";
import type { SchedulerSnapshot } from "./scheduler.ts";

export interface InstalledJob {
  /** The program the job runs, then its arguments. */
  command: string[];
  env: Record<string, string>;
  schedule: JobSpec["schedule"] | null;
  /** The service's and the timer's descriptions, which only systemd keeps. */
  description?: string;
  timerDescription?: string;
}

/** Each value `systemd()` in `scheduler.ts` quoted: backslash escapes, then `%%`. */
function systemdValues(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
    (match[1] as string).replace(/\\(.)/g, "$1").replace(/%%/g, "%"),
  );
}

/** The service's `Environment=` lines, as the variables they set. */
function systemdEnvironment(service: string): Record<string, string> {
  return Object.fromEntries(
    [...service.matchAll(/^Environment=(".*")$/gm)].flatMap((match) => {
      const [entry = ""] = systemdValues(match[1] as string);
      const at = entry.indexOf("=");
      return at > 0 ? [[entry.slice(0, at), entry.slice(at + 1)]] : [];
    }),
  );
}

/** The service's and the timer's `Description=`, where each has one. */
function systemdDescriptions(
  service: string,
  timer: string,
): Pick<InstalledJob, "description" | "timerDescription"> {
  const description = /^Description=(.*)$/m.exec(service)?.[1];
  const timerDescription = /^Description=(.*)$/m.exec(timer)?.[1];
  return {
    ...(description === undefined ? {} : { description }),
    ...(timerDescription === undefined ? {} : { timerDescription }),
  };
}

function systemdJob(files: Record<string, string>): InstalledJob | null {
  const named = (suffix: string) =>
    Object.entries(files).find(([path]) => path.endsWith(suffix))?.[1];
  const service = named(".service");
  const timer = named(".timer");
  const exec =
    service === undefined ? undefined : /^ExecStart=(.*)$/m.exec(service)?.[1];
  if (service === undefined || timer === undefined || exec === undefined)
    return null;
  return {
    // ExecStart= reads `$$` as a literal dollar.
    command: systemdValues(exec).map((value) =>
      value.replace(/\$\$/g, () => "$"),
    ),
    env: systemdEnvironment(service),
    schedule: installedSchedule("systemd", timer),
    ...systemdDescriptions(service, timer),
  };
}

function launchdJob(plist: string): InstalledJob | null {
  const program = /<key>ProgramArguments<\/key>\s*<array>(.*?)<\/array>/s.exec(
    plist,
  )?.[1];
  if (program === undefined) return null;
  const command = [...program.matchAll(/<string>(.*?)<\/string>/gs)].map(
    (match) => unxml(match[1] as string),
  );
  // An environment that cannot be read whole is a job that cannot be read:
  // a refresh would otherwise rewrite it without what it could not read.
  const env = parseLaunchdEnvironment(plist);
  if (!env.ok) return null;
  return {
    command,
    env: env.value,
    schedule: installedSchedule("launchd", plist),
  };
}

/** The crontab line marked `# <name>`: `<schedule> 'env' 'K=V'… <command>`. */
function cronJob(crontab: string, name: string): InstalledJob | null {
  const marker = ` # ${name}`;
  const line = crontab.split("\n").find((entry) => entry.endsWith(marker));
  if (line === undefined) return null;
  const fields = line.slice(0, -marker.length).split(" ");
  // Cron reads `\%` as a percent sign (`cronCommand` in scheduler.ts).
  const words = shellWords(fields.slice(5).join(" ").replace(/\\%/g, "%"));
  if (words?.[0] !== "env") return null;
  const env: Record<string, string> = {};
  let index = 1;
  for (; index < words.length; index++) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(
      words[index] as string,
    );
    if (!match) break;
    env[match[1] as string] = match[2] as string;
  }
  return {
    command: words.slice(index),
    env,
    schedule: installedSchedule("cron", line),
  };
}

/**
 * Whether the snapshot holds any part of the job: a unit file, the plist or
 * the marked crontab line. A job that is present but not readable
 * (`readInstalledJob` null) is a broken installation, not an absent one.
 */
export function jobPresent(snapshot: SchedulerSnapshot): boolean {
  if (snapshot.scheduler === "cron")
    return (snapshot.files.crontab ?? "")
      .split("\n")
      .some((line) => line.endsWith(` # ${snapshot.spec.name}`));
  return (
    Object.values(snapshot.files).some((text) => text !== null) ||
    Object.keys(snapshot.undecoded ?? {}).length > 0
  );
}

/** The job the snapshot found, as its install wrote it; null when none is installed or it cannot be read. */
export function readInstalledJob(
  snapshot: SchedulerSnapshot,
): InstalledJob | null {
  // Kept only as bytes: a job is never read from a guessed decoding.
  if (Object.keys(snapshot.undecoded ?? {}).length > 0) return null;
  const present = Object.fromEntries(
    Object.entries(snapshot.files).filter(
      (entry): entry is [string, string] => entry[1] !== null,
    ),
  );
  if (snapshot.scheduler === "cron")
    return cronJob(present.crontab ?? "", snapshot.spec.name);
  if (snapshot.scheduler === "launchd") {
    const plist = Object.values(present)[0];
    return plist === undefined ? null : launchdJob(plist);
  }
  return systemdJob(present);
}
