/** A duration setting of the machine file or a repository's `dispatch` section, read into milliseconds, and a span written in whole minutes. */
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";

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
