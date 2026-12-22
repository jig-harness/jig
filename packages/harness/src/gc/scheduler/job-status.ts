/**
 * Whether the job is installed, on which scheduler and where, its
 * schedule and its next run: what `jig status` shows. It
 * is read from what the scheduler holds, never from what an install would
 * write now, so a job installed before a configuration change shows the
 * schedule it actually has.
 */
import { isoOf, parseMs } from "../../../../../plugin/shared/time.ts";
import type { JobSpec } from "./job-spec.ts";
import {
  detectScheduler,
  type Scheduler,
  type SchedulerSnapshot,
  snapshotScheduler,
} from "./scheduler.ts";

type Schedule = JobSpec["schedule"];

/** The latest run the receipts record. */
export interface LastRun {
  runId: string;
  startedAt: string;
  completed: boolean;
  exitStatus: number;
  /** The receipt's file. */
  path: string;
  /** Why the run failed, for a person; absent when it passed or its receipt does not say. */
  reason?: string;
  /**
   * The failed runs in a row that this one ends: how many, and when the
   * first of them started; `capped` when the read stopped at its limit, so
   * there were at least that many. Absent when the run passed.
   */
  failing?: { runs: number; since: string; capped: boolean };
  /**
   * Set when the read spent its limit on receipts that are no evidence of a
   * run, so the last run is unknown rather than absent: the count read. The
   * run's own fields are then empty.
   */
  unread?: number;
}

/** The job's entry in `jig status`. */
export interface ComponentStatus {
  component: string;
  /** Whether the scheduler holds the component's job. */
  installed: boolean;
  /** Where the job is, or why there is none. */
  detail: string;
  /** Set when the scheduler could not be read: whether the job exists is then unknown. */
  error?: string;
  /** The installed job's schedule in words (`daily at 04:00`, `every 5 minutes`). */
  schedule: string | null;
  /** When the installed job runs next (an ISO time), where the schedule alone tells. */
  nextRun: string | null;
  lastRun: LastRun | null;
}

/** The installed job's text that holds its schedule, and where it is; null when absent. */
function installedJob(
  snapshot: SchedulerSnapshot,
): { text: string; where: string; active: boolean } | null {
  const { spec } = snapshot;
  if (snapshot.scheduler === "cron") {
    const line = (snapshot.files.crontab ?? "")
      .split("\n")
      .find((entry) => entry.endsWith(` # ${spec.name}`));
    return line === undefined
      ? null
      : { text: line, where: `crontab: # ${spec.name}`, active: true };
  }
  const suffix =
    snapshot.scheduler === "launchd"
      ? `${spec.label}.plist`
      : `${spec.name}.timer`;
  const entry = Object.entries(snapshot.files).find(
    ([path, text]) => path.endsWith(suffix) && text !== null,
  );
  if (entry === undefined) return null;
  const [path, text] = entry;
  const states = [
    ...(snapshot.enabled ? [] : ["not enabled"]),
    ...(snapshot.active ? [] : ["not active"]),
  ];
  return {
    text: text as string,
    where: `${snapshot.scheduler}: ${path}${states.length ? ` (${states.join(", ")})` : ""}`,
    active: snapshot.active,
  };
}

/** The schedule the scheduler's own text states, in the forms `jobFiles` writes. */
export function installedSchedule(
  scheduler: Scheduler,
  text: string,
): Schedule | null {
  const number = (pattern: RegExp) => {
    const match = pattern.exec(text);
    return match ? Number(match[1]) : null;
  };
  const daily =
    scheduler === "systemd"
      ? number(/^OnCalendar=\*-\*-\* (\d{2}):00:00$/m)
      : scheduler === "launchd"
        ? number(/<key>Hour<\/key><integer>(\d+)<\/integer>/)
        : number(/^0 (\d+) \* \* \* /);
  if (daily !== null) return { hour: daily };
  if (scheduler === "systemd") return systemdInterval(number);
  if (scheduler === "launchd") {
    const seconds = number(
      /<key>StartInterval<\/key><integer>(\d+)<\/integer>/,
    );
    if (seconds === null) return null;
    return seconds % 60 === 0
      ? { everyMinutes: seconds / 60 }
      : { everySeconds: seconds };
  }
  const minutes = number(/^\*\/(\d+) \* \* \* \* /);
  if (minutes !== null) return { everyMinutes: minutes };
  const hours = number(/^0 \*\/(\d+) \* \* \* /);
  return hours === null ? null : { everyMinutes: hours * 60 };
}

/** A systemd timer's interval, in minutes or seconds, after each start or after each exit. */
function systemdInterval(
  number: (pattern: RegExp) => number | null,
): Schedule | null {
  for (const [key, afterExit] of [
    ["OnUnitInactiveSec", true],
    ["OnUnitActiveSec", false],
  ] as const) {
    const flag = afterExit ? { afterExit: true } : {};
    const minutes = number(new RegExp(`^${key}=(\\d+)min$`, "m"));
    if (minutes !== null) return { everyMinutes: minutes, ...flag };
    const seconds = number(new RegExp(`^${key}=(\\d+)s$`, "m"));
    if (seconds !== null) return { everySeconds: seconds, ...flag };
  }
  return null;
}

export function describeSchedule(schedule: Schedule): string {
  if ("hour" in schedule)
    return `daily at ${String(schedule.hour).padStart(2, "0")}:00`;
  const [count, unit] =
    "everySeconds" in schedule
      ? [schedule.everySeconds, "second"]
      : [schedule.everyMinutes, "minute"];
  return `every ${count} ${unit}${count === 1 ? "" : "s"}${schedule.afterExit ? " after exit" : ""}`;
}

/**
 * When a daily job runs next: its hour today, local time, or tomorrow once
 * that has passed. An interval's next run depends on when the scheduler last
 * started it, so it is not told.
 */
export function nextRun(
  schedule: Schedule,
  now: Temporal.Instant,
): Temporal.Instant | null {
  if (!("hour" in schedule)) return null;
  const timeZone = Temporal.Now.timeZoneId();
  const plainTime = new Temporal.PlainTime(schedule.hour);
  // An hour the clocks skipped runs at the first moment after it.
  const at = (date: Temporal.PlainDate) =>
    date.toZonedDateTime({ timeZone, plainTime }).toInstant();
  const today = now.toZonedDateTimeISO(timeZone).toPlainDate();
  const next = at(today);
  return Temporal.Instant.compare(next, now) > 0
    ? next
    : at(today.add({ days: 1 }));
}

/**
 * The status of a component whose work runs as the job `spec` names.
 * `absent` says why a job that is not installed is not, when the component
 * knows more than that it is missing.
 */
export async function scheduledStatus(
  component: string,
  spec: JobSpec,
  lastRun: LastRun | null,
  absent?: string,
  now = Temporal.Now.instant(),
): Promise<ComponentStatus> {
  const missing = (detail: string): ComponentStatus => ({
    component,
    installed: false,
    detail,
    schedule: null,
    nextRun: null,
    lastRun,
  });
  const detected = detectScheduler();
  if (!detected.ok) return missing(detected.failure.reason);
  const scheduler = detected.value;
  const snapshot = await snapshotScheduler(scheduler, spec);
  if (!snapshot.ok) {
    // One component's unreadable scheduler must not hide the others' status.
    const message = `scheduler state unreadable: ${snapshot.failure.reason}`;
    return { ...missing(message), error: message };
  }
  const job = installedJob(snapshot.value);
  if (job === null) return missing(absent ?? "no job installed");
  const schedule = installedSchedule(scheduler, job.text);
  return {
    component,
    installed: true,
    detail: job.where,
    schedule: schedule === null ? null : describeSchedule(schedule),
    nextRun:
      schedule === null || !job.active ? null : nextIso(nextRun(schedule, now)),
    lastRun,
  };
}

function nextIso(next: Temporal.Instant | null): string | null {
  return next === null ? null : isoOf(next);
}

/** `iso` as local time to the minute (`2026-11-02 04:00`); a string that is no time, as it is. */
function localMinute(iso: string): string {
  const ms = parseMs(iso);
  if (!Number.isFinite(ms)) return iso;
  return Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(Temporal.Now.timeZoneId())
    .toPlainDateTime()
    .toString({ smallestUnit: "minute" })
    .replace("T", " ");
}

/** `jig status` for people: the job, schedule and last run. */
export function formatStatus(status: ComponentStatus): string {
  const lines = [
    `${status.component}: ${status.error !== undefined ? "unknown" : status.installed ? "installed" : "not installed"} (${status.detail})`,
  ];
  if (status.schedule !== null)
    lines.push(
      `  schedule: ${status.schedule}${status.nextRun === null ? "" : `, next run ${localMinute(status.nextRun)}`}`,
    );
  const run = status.lastRun;
  lines.push(
    run === null
      ? "  last run: none"
      : run.unread !== undefined
        ? `  last run: unknown, the newest ${run.unread} receipts hold no run that completed (${run.path})`
        : `  last run: ${run.runId}, started ${localMinute(run.startedAt)}, ${run.completed ? `exit ${run.exitStatus}` : "incomplete"} (${run.path})`,
  );
  return lines.join("\n");
}
