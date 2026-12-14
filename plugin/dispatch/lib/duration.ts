/** A duration setting of the machine file or a repository's `dispatch` section, read into milliseconds, and a span written in whole minutes. */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

const UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
/** The longest duration any setting takes: inside the 2,147,483,647 ms a timer holds, which the deadlines of child processes are armed with. */
const MAX_DURATION_MS = 24 * 86_400_000;

/** A duration such as `90s`, `5m`, `1h` or `7d`, in milliseconds; `invalid` names `where` when it is not one. */
export function duration(
  value: unknown,
  where: string,
): Outcome<number, "invalid"> {
  const match =
    typeof value === "string" ? /^(\d+)\s*([smhd])$/.exec(value.trim()) : null;
  const ms = match ? Number(match[1]) * (UNITS[match[2] as string] ?? 0) : 0;
  if (!match || ms <= 0 || ms > MAX_DURATION_MS)
    return failed(
      "invalid",
      `${where} must be a positive duration such as 90s, 5m, 1h or 7d, at most 24d`,
    );
  return ok(ms);
}

/** An optional duration: `fallback` when the value is absent, else as `duration` reads it. */
export function optionalDuration(
  value: unknown,
  where: string,
  fallback: number,
): Outcome<number, "invalid"> {
  return value === undefined || value === null
    ? ok(fallback)
    : duration(value, where);
}

/** A span as the reports write it: whole minutes, rounded down (`90m`). */
export function minutes(ms: number): string {
  return `${Math.floor(ms / 60_000)}m`;
}

/** How often the local loop runs when the file says nothing. */
export const LOCAL_LOOP_DEFAULT_MS = 30_000;
/** The shortest interval the loop takes: each run reads every launch record and the process table. */
const LOCAL_LOOP_MIN_MS = 10_000;
/** The longest: an hour, the longest step a crontab line keeps for an interval under a day that is not a divisor of one. */
const LOCAL_LOOP_MAX_MS = 3_600_000;

/** An interval for the loop, `where` naming the setting or option it came from: whole seconds, minutes or hours, from 10s to 1h. */
export function localInterval(
  value: unknown,
  where: string,
): Outcome<number, "invalid"> {
  const ms = duration(value, where);
  if (!ms.ok)
    return failed(
      "invalid",
      `${where} must be whole seconds, minutes or hours, such as 30s or 1m: ${String(value)}`,
    );
  if (ms.value < LOCAL_LOOP_MIN_MS)
    return failed(
      "invalid",
      `${where} must be at least ${LOCAL_LOOP_MIN_MS / 1000}s: ${String(value)}`,
    );
  if (ms.value > LOCAL_LOOP_MAX_MS)
    return failed("invalid", `${where} must be at most 1h: ${String(value)}`);
  return ok(ms.value);
}
