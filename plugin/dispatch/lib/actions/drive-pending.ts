/**
 * What a pending re-arm or takeover record's fresh read says about it: whether
 * its rearm request or ledger moved since the record was written, and whether
 * the record is one no launch has started yet, which a move releases.
 */
import type { Outcome } from "../../../shared/outcome.ts";
import type { LaunchRecord } from "../launches.ts";
import { sameFacts } from "../recovery-facts.ts";
import type { DrivenPr } from "../types.ts";
import { changedStale } from "./drive-class.ts";
import { factsOf } from "./drive-hold.ts";
import {
  type ApplyState,
  dropPendingRecord,
  type LaunchClaimer,
} from "./launch.ts";

export const EARLIER_REARM = "a rearm request for an earlier stop is pending";

export function requestMoved(pr: DrivenPr, id: unknown): boolean {
  return pr.evidence.rearm !== true || pr.evidence.rearmRequestId !== id;
}

const unstarted = (record: LaunchRecord) =>
  record.launchCalled !== true && record.attempts.length === 0;

export function unstartedRearm(record: LaunchRecord): boolean {
  return record.rearmRequestId !== undefined && unstarted(record);
}

/** A steward's extra CI re-drive whose launch never started. */
function unstartedRedrive(record: LaunchRecord): boolean {
  return (
    record.stewardDecision !== undefined &&
    record.redrive?.mechanicalStop === "ci-repair" &&
    unstarted(record)
  );
}

/** Whether a record's rearm request ended before any launch of it started: its pull request closed or its request moved. */
export function unstartedRequestEnded(
  record: LaunchRecord,
  again: Outcome<DrivenPr | null>,
): boolean {
  if (!unstartedRearm(record)) return false;
  if (!again.ok) return again.failure.code === "not-open";
  const live = again.value;
  return (
    live === null ||
    (live.readFailed !== true && requestMoved(live, record.rearmRequestId))
  );
}

/** Why a recorded launch no longer matches the ledger or its rearm request; `null` when it does. */
export function movedSinceRecord(
  record: LaunchRecord,
  read: DrivenPr,
): string | null {
  if (read.evidence.rearmMoved === true) return EARLIER_REARM;
  if (!sameFacts(record.facts, factsOf(read)))
    return `its ledger changed since the launch (now ${factsOf(read)})`;
  if (record.rearmLabel != null && requestMoved(read, record.rearmRequestId))
    return "the rearm request changed or expired since the launch was recorded";
  return null;
}

/** Why a recorded launch's pull request no longer shows the change the record re-drives; `null` when it does. */
export const staleSince = (record: LaunchRecord, read: DrivenPr) =>
  changedStale(record.redrive, read);

/** A stop-scoped request may reserve a different change if this launch never started. */
export function releaseMovedRequest(
  state: ApplyState,
  record: LaunchRecord,
  read: DrivenPr,
): string | null {
  if (
    !unstartedRearm(record) ||
    read.evidence.staleConverged !== true ||
    read.readFailed === true
  )
    return null;
  const why = staleSince(record, read);
  return why !== null && dropPendingRecord(state, record)
    ? `${why}; its unstarted launch record was released`
    : null;
}

/**
 * Why a pending record is not replayed, as `why` reads it, releasing the
 * record when it is a steward re-drive no launch started and a readable read
 * shows its head or ledger moved: the record would otherwise hold the pull
 * request at the new head. The steward's reservation stays spent.
 */
export function releasedRedrive(
  state: ApplyState,
  record: LaunchRecord,
  read: DrivenPr,
  why: (record: LaunchRecord, read: DrivenPr) => string | null,
): string | null {
  const reason = why(record, read);
  if (
    reason === null ||
    read.readFailed === true ||
    !unstartedRedrive(record) ||
    !dropPendingRecord(state, record)
  )
    return reason;
  return `${reason}; its unstarted steward re-drive record was released`;
}

/**
 * A pending record's claim is checked where another host reads it before
 * every replay: a record never launched (a tick stopped between writing it
 * and its launch) may never have been claimed, and one that was launched
 * without an answer may have lost its claim since, to another host's or to a
 * person's deletion. It claims now, which is a no-op while its own claim
 * holds the launch, and a claim refused gives the record back. Why it must
 * not be replayed (`null` when it may) and the claim that holds it, to give
 * back should the replay start nothing.
 */
export async function unclaimed(
  state: ApplyState,
  record: LaunchRecord,
  claimer: LaunchClaimer | undefined,
): Promise<{ blocked: string | null; claim: number | null }> {
  if (claimer === undefined) return { blocked: null, claim: null };
  const taken = await claimer.claim(record, true);
  if (!("refused" in taken)) return { blocked: null, claim: taken.claim };
  const why = `its launch is not claimed where another host reads it: ${taken.refused}`;
  if (taken.uncertain === true)
    return { blocked: `${why}; the record is kept`, claim: null };
  const blocked = dropPendingRecord(state, record)
    ? `${why}; the record is given back`
    : `${why}; the record is kept, since its launch started meanwhile`;
  return { blocked, claim: null };
}
