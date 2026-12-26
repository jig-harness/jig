/**
 * The status report every evaluation fills in (`evaluate.ts`) and
 * `drive-status.ts --json` prints: its fields, and the empty report an
 * evaluation starts from, in which every measurement reads as not measured.
 */
import type { RecordedRoundEvidence } from "../state/churn-facts.ts";
import type { RoundGap } from "../state/round-records.ts";
import type { CiReport } from "./evidence.ts";
import type { StaleHold } from "./held-evidence.ts";
import type { OpenComments } from "./round-observation.ts";
import type { ProbeFailure } from "./probe-stop.ts";
import {
  currentMs,
  isoFromMs,
} from "../../../../../../../plugin/shared/time.ts";

export interface StatusReport extends CiReport {
  state: string;
  reason: string;
  failure?: ProbeFailure;
  apiHead: string;
  localHead: string;
  mergeable: string;
  mergeStateStatus: string;
  baseRefName: string;
  headRefName: string;
  baseHead: string;
  createdAt: string;
  /** `null` until the snapshot measured it, for the same reason the work
   * counts below start null: `false` is the claim "GitHub answered, and this
   * PR is Ready for review", and every gate ahead of the snapshot returns
   * without having asked. */
  isDraft: boolean | null;
  /** On `CHECK_RUNS_UNREADABLE`: the pages read, `null` when gh did not say. */
  listingPagesRead?: number | null;
  /** On `CHECK_RUNS_UNREADABLE`: the listing has more pages than a read takes. */
  listingAtBound?: boolean;
  reviewerPresent: boolean;
  /** Check-run changes observed even while the aggregate CI state stays the same. */
  checkProgress?: string;
  reviewerStatus: string;
  reviewerConclusion: string;
  /** Whether the reviewer's check on the head says it will not retry (`reviewerGaveUp`). */
  reviewerGaveUp: boolean;
  reviewedSha: string;
  reviewedShaSource: string;
  /** The work counts start EMPTY ("not measured", JSON null). Zero is a
   * measurement — "the enumerator ran and found none" — and `evaluate()`
   * returns from the liveness, head-sync and reviewer gates long before it
   * enumerates anything. Initialised to 0 these published `unresolvedThreads:
   * 0` from those gates, indistinguishable from a clean round; observed
   * directly while driving a PR whose AWAITING_REVIEWER report said zero while
   * nine threads were live. */
  threadsOpen: number | null;
  threadsParked: number | null;
  summaryTotal: number | null;
  summaryUnaddressed: number | null;
  /** Parked summary-only findings, the finding-side counterpart of
   * `threadsParked`. Published for the same reason that one is: parking is
   * progress, and a consumer that can see it only for threads reads a pass that
   * parked a finding as a pass that did nothing (drive.ts's stall fingerprint
   * stopped a productive drive at exit 13). Both are derived from the same
   * parked-key set below. */
  summaryParked: number | null;
  /**
   * WHICH items are open, not just how many — the unresolved threads' node
   * ids, the unaddressed summary findings' fingerprints, and the parked keys,
   * each sorted so the serialization is order-independent.
   *
   * A cardinality is not an identity, and a consumer comparing two gates on
   * counts alone calls a SUBSTITUTION unchanged: a pass resolves thread A while
   * the reviewer posts thread B, the count stays 1, and every count- derived
   * field is identical across a round that did real work (drive.ts's stall stop
   * then exits 13 claiming nothing changed). The same substitution happens to
   * summary findings, and to a parked item traded for another.
   *
   * `null` carries the same meaning as the counts beside them: not measured.
   */
  openThreadKeys: string[] | null;
  /** Latest comment per open thread; null when a version could not be read. */
  openThreadVersions: [string, string][] | null;
  /** The comments on the open threads, or why they are not known. */
  openThreadComments: OpenComments | RoundGap;
  summaryUnaddressedKeys: string[] | null;
  /** Live backlog entries the reviewer re-detected at the current PR head. */
  summaryRedetectedKeys: string[] | null;
  /** Live carried entries without a current-head confirmation. */
  summaryCarriedForwardUnverifiedKeys: string[] | null;
  /** Carried entries answered accepted or moot at the head under review. */
  summaryCarriedForwardVerifiedFixedKeys: string[] | null;
  /** Carried or re-detected entries settled by a durable deferred answer. */
  summaryDeferredKeys: string[] | null;
  summaryIgnoredBacklogKeys: string[] | null;
  /** The unaddressed summary findings the reviewer renders as not blocking, which the divergence stop leaves out. */
  summaryNotBlockingKeys: string[] | null;
  /** Unaddressed summary findings with a live held disposition. */
  summaryHeldKeys: string[] | null;
  /** Unaddressed finding holds whose promised fix has no recorded push stamp. */
  summaryHeldUndispatchedKeys: string[] | null;
  /**
   * Thread holds whose recorded round is not the current one — an earlier
   * round's hold, or an unconfirmed hold at `-1` — each `{ key, kind: "thread",
   * round, currentRound }`. `null` when the held batch or its round could not
   * be read. A pass re-confirms these before triage because
   * `claim-held --kind thread` refuses them in `finish-round.ts` after the
   * push has landed.
   */
  staleHolds: StaleHold[] | null;
  parkedItemKeys: string[] | null;
  /** The parked keys a `HITL_PARKED` stop waits on; `null` when not measured. */
  actionableParkKeys: string[] | null;
  /** The parks of the brake's own decision class, as the drive state classes them. */
  churnParkKeys: string[] | null;
  /**
   * WHICH FILES this round's open findings anchor to — threads AND
   * summary-only findings both, sorted, de-duplicated, `null` when nothing
   * enumerated them (the same not-measured meaning every field above
   * carries, and the same reason it must not be `[]`: an empty array is the
   * positive claim "the reviewer found nothing on any file", which is
   * precisely what a same-file recurrence check must never be told on a
   * gate that returned before enumerating).
   *
   * The durable input to `structuralEscalationDue`. A summary-only
   * finding creates no thread (`summaryFindings` above, and
   * `summary-findings.ts`'s own doc comment on why), so a recurrence signal
   * fed only by threads never arms for one that keeps landing on the same
   * file across rounds — this field is the
   * anchor set the signal is actually documented to cover, not "threads
   * plus a gap". A thread with no `path` — a PR-level comment — contributes
   * nothing, because a signal about one file recurring cannot be fed by a
   * finding that names no file; the same holds for an `unaccounted` summary
   * slot, whose sentinel `'(unknown)'` path names no file either. A PARKED
   * item's path also contributes nothing, whichever kind it is, even while
   * it stays open on GitHub: it is a human decision already made, not a
   * recurring root cause the fix keeps missing, and counting it would arm
   * the signal for as long as the parked item sits there rather than on new
   * evidence.
   */
  openThreadPaths: string[] | null;
  /**
   * Whether those same live findings included a `high` or `blocker` one;
   * `null` when nothing enumerated them (`round-evidence.ts`).
   */
  roundSevere: boolean | null;
}

/** On `CHECK_RUNS_UNREADABLE`: what the driver records on its stop. */
export function optionalListingFields(report: StatusReport) {
  return report.listingPagesRead === undefined
    ? {}
    : { listingPagesRead: report.listingPagesRead };
}

/** The CI fields `drive-status.ts --json` prints for `report`. */
export function ciPayload(report: StatusReport) {
  return {
    ci: report.ci,
    failingCheckNames: report.failingCheckNames,
    failingCheckRunNames: report.failingCheckRunNames,
    failingStatusNames: report.failingStatusNames,
    pendingCheckRunNames: report.pendingCheckRunNames,
    pendingStatusNames: report.pendingStatusNames,
    unsettledCheckRunNames: report.unsettledCheckRunNames,
    unsettledStatusNames: report.unsettledStatusNames,
    completedCheckRunNames: report.completedCheckRunNames,
    completedStatusNames: report.completedStatusNames,
    failingRuns: report.failingRuns,
    failingStatuses: report.failingStatuses ?? null,
  };
}

/** The reviewer fields `drive-status.ts --json` prints for the report. */
export function reviewerPayload(report: StatusReport, app: string | null) {
  return {
    app,
    present: report.reviewerPresent,
    status: report.reviewerStatus,
    conclusion: report.reviewerConclusion,
    gaveUp: report.reviewerGaveUp,
    reviewedSha: report.reviewedSha,
    reviewedShaSource: report.reviewedShaSource,
  };
}

/** Review comments observed on the open threads, excluding the drive's own replies and transparent follow-ups; `null` when unread or truncated. */
function observedReviewComments(
  comments: OpenComments | RoundGap,
): number | null {
  if (typeof comments === "string") return null;
  const replies = new Set(comments.replies);
  return comments.ids.filter((id) => !replies.has(id)).length;
}

/** The round observation `record-paths` records for this round, stamped at write time. */
export function roundObservationOf(
  report: StatusReport,
): RecordedRoundEvidence {
  return {
    head: report.apiHead || null,
    newComments: observedReviewComments(report.openThreadComments),
    unresolvedThreads: report.threadsOpen ?? null,
    observedAt: isoFromMs(currentMs()),
    buildFailed:
      report.failingCheckNames == null
        ? null
        : report.failingCheckNames.length > 0,
    hasConflict:
      report.mergeable === "CONFLICTING"
        ? true
        : report.mergeable === "MERGEABLE"
          ? false
          : null,
  };
}

export function emptyReport(): StatusReport {
  return {
    state: "",
    reason: "",
    apiHead: "",
    localHead: "",
    mergeable: "",
    mergeStateStatus: "",
    baseRefName: "",
    headRefName: "",
    baseHead: "",
    createdAt: "",
    isDraft: null,
    reviewerPresent: false,
    reviewerStatus: "",
    reviewerConclusion: "",
    reviewerGaveUp: false,
    reviewedSha: "",
    reviewedShaSource: "",
    threadsOpen: null,
    threadsParked: null,
    summaryTotal: null,
    summaryUnaddressed: null,
    summaryParked: null,
    openThreadKeys: null,
    openThreadVersions: null,
    openThreadComments: "not-read",
    summaryUnaddressedKeys: null,
    summaryRedetectedKeys: null,
    summaryCarriedForwardUnverifiedKeys: null,
    summaryCarriedForwardVerifiedFixedKeys: null,
    summaryDeferredKeys: null,
    summaryIgnoredBacklogKeys: null,
    summaryNotBlockingKeys: null,
    summaryHeldKeys: null,
    summaryHeldUndispatchedKeys: null,
    staleHolds: null,
    parkedItemKeys: null,
    actionableParkKeys: null,
    churnParkKeys: null,
    openThreadPaths: null,
    roundSevere: null,
    ci: "",
    failingCheckNames: null,
    failingCheckRunNames: null,
    failingStatusNames: null,
    pendingCheckRunNames: null,
    pendingStatusNames: null,
    unsettledCheckRunNames: null,
    unsettledStatusNames: null,
    completedCheckRunNames: null,
    completedStatusNames: null,
    failingRuns: null,
  };
}
