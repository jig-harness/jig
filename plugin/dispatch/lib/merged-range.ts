/**
 * The merge times a listing of merged pull requests covers: at or after
 * `since`, and before `until` where one is given.
 */
import { isoFromMs, parseMs } from "../../shared/time.ts";

/** The moment `at` as the forge search takes one: UTC, to the second. */
const stampOf = (at: string): string =>
  `${isoFromMs(parseMs(at)).slice(0, 19)}Z`;

/**
 * The forge search's `merged:` range. With `until` it names both moments, so
 * the merges counted against the forge's result cap are those between them.
 */
export function mergedRange(since: string, until?: string): string {
  return until === undefined
    ? `>=${since.slice(0, 10)}`
    : `${stampOf(since)}..${stampOf(until)}`;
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
