/**
 * The merge times a listing of merged pull requests covers: at or after
 * `since`, and before `until` where one is given.
 */
import { isoFromMs, parseMs } from "../../shared/time.ts";

/** The UTC day (`YYYY-MM-DD`) `days` days from the moment `at`. */
const dayOf = (at: string, days: number): string =>
  isoFromMs(parseMs(at) + days * 86_400_000).slice(0, 10);

/** The forge search's `merged:` range: with `until`, the days between, a day wider each way whatever the forge makes of a bare date. */
export function mergedRange(since: string, until?: string): string {
  return until === undefined
    ? `>=${since.slice(0, 10)}`
    : `${dayOf(since, -1)}..${dayOf(until, 1)}`;
}

/** Whether `at` is in the range, to the moment. */
export function mergedWithin(
  at: string,
  since: string,
  until?: string,
): boolean {
  const ms = parseMs(at);
  return ms >= parseMs(since) && (until === undefined || ms < parseMs(until));
}
