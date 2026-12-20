/**
 * The calendar part of each scheduler's job, written from a `JobSpec`'s
 * schedule: a launchd job's `StartCalendarInterval` or `StartInterval`, a
 * systemd timer's `OnCalendar=` or `OnUnitActiveSec=`, a crontab line's
 * five fields. launchd and systemd take an interval in seconds; cron has
 * whole minutes only, so an interval in seconds runs there at the shortest
 * whole-minute step a crontab line keeps (`cronMinutes`), and the installer
 * says so. `job-status.ts` reads each form back.
 */
import { GcError } from "../../../../../plugin/shared/gc-error.ts";
import type { JobSpec } from "./job-spec.ts";

type Schedule = JobSpec["schedule"];

/** An interval schedule's length in seconds; `null` for a daily one. */
export function intervalSeconds(schedule: Schedule): number | null {
  if ("hour" in schedule) return null;
  return "everySeconds" in schedule
    ? schedule.everySeconds
    : schedule.everyMinutes * 60;
}

/**
 * The minutes a crontab line runs an interval of `seconds` at: rounded up
 * to a whole minute, then up to the next step that divides an hour, since
 * a cron step restarts each hour.
 */
function cronMinutes(seconds: number): number {
  let minutes = Math.max(1, Math.ceil(seconds / 60));
  while (minutes < 60 && 60 % minutes !== 0) minutes += 1;
  return minutes;
}

export function launchdSchedule(schedule: Schedule): string {
  return "hour" in schedule
    ? `<key>StartCalendarInterval</key><dict><key>Hour</key><integer>${schedule.hour}</integer><key>Minute</key><integer>0</integer></dict>`
    : `<key>StartInterval</key><integer>${intervalSeconds(schedule)}</integer>`;
}

export function systemdSchedule(schedule: Schedule): string {
  if ("hour" in schedule)
    return `OnCalendar=*-*-* ${String(schedule.hour).padStart(2, "0")}:00:00\nPersistent=true`;
  const repeat = schedule.afterExit ? "OnUnitInactiveSec" : "OnUnitActiveSec";
  if ("everyMinutes" in schedule)
    return `OnActiveSec=1min\n${repeat}=${schedule.everyMinutes}min`;
  // A timer's default accuracy is a minute, which would stretch an interval under one.
  const seconds = schedule.everySeconds;
  return `OnActiveSec=${seconds}s\n${repeat}=${seconds}s\nAccuracySec=1s`;
}

export function cronSchedule(schedule: Schedule): string {
  if ("hour" in schedule) return `0 ${schedule.hour} * * *`;
  if ("everySeconds" in schedule)
    return cronStep(cronMinutes(schedule.everySeconds));
  return cronStep(schedule.everyMinutes);
}

/** A crontab line's step for `minutes`: only an interval that divides an hour or a day evenly keeps its cadence. */
function cronStep(minutes: number): string {
  if (minutes < 60 && 60 % minutes === 0) return `*/${minutes} * * * *`;
  const hours = minutes / 60;
  if (Number.isInteger(hours) && hours < 24 && 24 % hours === 0)
    return `0 */${hours} * * *`;
  throw new GcError(
    `A crontab line cannot run every ${minutes} minutes; use an interval that divides an hour or a day evenly`,
  );
}
