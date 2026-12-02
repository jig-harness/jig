/**
 * How many launches of one drive in a row may end the same way before the
 * drive is a person's (`repeated-ends.ts`). Launch record retention
 * (`launch-keep.ts`) keeps that many records at the tail of a drive, so it
 * reads these without the settlement's imports.
 */
import {
  DRIVE_EXIT,
  DRIVER_REFUSAL_EXITS,
} from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";

import type { ReadRecord } from "./launches.ts";
import { NO_CAUSE_FACTS, prHeadOf } from "./recovery-facts.ts";

/** How a launch affects the sequence of re-arms ending with exit 4. */
function notSettledEnd(record: ReadRecord): "count" | "skip" | "break" {
  if (record.record.rearmRequestId != null) return "break";
  if (
    record.record.action !== "rearm" ||
    record.record.facts?.startsWith(NO_CAUSE_FACTS)
  )
    return "skip";
  return record.state.kind === "ended" &&
    record.state.exit.code === DRIVE_EXIT.NOT_SETTLED
    ? "count"
    : "break";
}

/** The head a launch with no readable head stands for: unread launches count together, without borrowing a later head. */
export const UNREAD_HEAD = "";

/** The consecutive failed re-arms whose launch did not read a head. */
function unreadRun(newest: readonly ReadRecord[]): ReadRecord[] {
  const run: ReadRecord[] = [];
  for (const record of newest) {
    const end = notSettledEnd(record);
    if (end === "break" || prHeadOf(record.record.heads) !== null) break;
    if (end === "count") run.push(record);
  }
  return run;
}

/** The failed re-arms attributed to one recorded head, skipping unread launches. */
function recordedHeadRun(
  newest: readonly ReadRecord[],
  requestedHead: string,
): { head: string; run: ReadRecord[] } | null {
  let head = requestedHead;
  const run: ReadRecord[] = [];
  for (const record of newest) {
    const end = notSettledEnd(record);
    if (end === "break") break;
    const launchedHead = prHeadOf(record.record.heads);
    if (launchedHead === null) continue;
    if (head === UNREAD_HEAD) {
      head = launchedHead;
      run.length = 0;
    } else if (launchedHead !== head) {
      break;
    }
    if (end === "count") run.push(record);
  }
  return run.length === 0 ? null : { head, run };
}

/** The newest bounded run whose launch recorded a pull-request head. */
export function latestRecordedNotSettledRun(
  newest: readonly ReadRecord[],
): { head: string; run: ReadRecord[] } | null {
  return recordedHeadRun(newest, UNREAD_HEAD);
}

/** The re-arms attributed to a recorded head, or to the independently capped unread tail when no recorded run remains. */
export function notSettledAtHead(
  newest: readonly ReadRecord[],
  head: string,
): { head: string; run: ReadRecord[]; last: ReadRecord } | null {
  const recorded = head === UNREAD_HEAD ? null : recordedHeadRun(newest, head);
  if (recorded !== null) {
    // An unread stop can set the backoff for a known-head run, but never adds
    // to that run or makes that readable head look capped.
    const unread = unreadRun(newest);
    return { ...recorded, last: unread[0] ?? (recorded.run[0] as ReadRecord) };
  }
  const unread = unreadRun(newest);
  if (unread.length === 0) return null;
  // A readable new head starts its own budget. The unread tail is only a
  // fallback when no launch recorded any head, rather than evidence against a
  // different head that appeared after those unread launches.
  if (head !== UNREAD_HEAD && latestRecordedNotSettledRun(newest) !== null)
    return null;
  // Without a recorded run, retain the unread evidence without assigning it
  // to a later readable head.
  return { head: UNREAD_HEAD, run: unread, last: unread[0] as ReadRecord };
}

/** The re-arms that may stop `NOT_SETTLED` on one head before the drive is a person's, unless the machine file says otherwise (`not_settled.notify_after`). */
export const NOT_SETTLED_REARMS = 3;
/** The most re-arms stopped `NOT_SETTLED` at the tail of a drive that retention keeps, and so the highest `not_settled.notify_after` the machine file takes. */
export const NOT_SETTLED_ENDS_KEPT = 10;
/** The takeovers that may fail on one set of ledger facts before the drive is a person's. */
export const FAILED_TAKEOVERS = 3;

/** The exits of a takeover another rule answers: none, a second driver's refusal, the usage error, and the account's or the forge's wall. */
const ANSWERED_ELSEWHERE: ReadonlySet<number> = new Set([
  0,
  DRIVE_EXIT.UNSUPPORTED_CLI,
  DRIVE_EXIT.QUOTA_PARKED,
  DRIVE_EXIT.FORGE_RATE_LIMITED,
  ...DRIVER_REFUSAL_EXITS,
]);

/** Whether a takeover that ended `code`, or on `signal` with no code, failed in a way no other rule answers, so it counts toward `FAILED_TAKEOVERS`. */
export function failedTakeoverExit(
  code: number | null,
  signal: string | null,
): boolean {
  return code === null ? signal !== null : !ANSWERED_ELSEWHERE.has(code);
}
