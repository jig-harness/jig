// Scope: the values the source storage exchanges with its callers: targets and
// the watermark a read is bound to, trusted reads, link assertions, coverage
// gaps, inventory scans and the projected source item.
import type {
  CiObservation,
  ForgeObservation,
  IssueDependencyRef,
  TrackerObservation,
} from "@jig/protocol/contract";

import type { PullReadinessFacts } from "../core/pull-readiness.ts";

export type SourceTrust = "connector" | "trusted";
export type SourceCoverage = "complete" | "partial" | "unknown";

/** One source target. `target` is the string its observations resolve to. */
export interface SourceTarget {
  readonly partition: string;
  readonly target: string;
}

/** A target with the fence it had before a read started; 0 before any fence. */
export interface CapturedTarget extends SourceTarget {
  readonly watermark: number;
  readonly baseRevision?: number;
  /** Source partition position taken before a tracker read. */
  readonly trackerRevision?: number;
}

/** One item, as its own partition and item key name it. */
export interface SourceItemRef {
  readonly partition: string;
  readonly item: string;
}

export type LinkRelation = "closes" | "links" | "blocked-by";

/** The links one producer asserts from the observed item to its peers. `peers`
 * is the producer's complete set for this scope and fact family: an assertion
 * it no longer makes is retracted, and nobody else's is touched. A read whose
 * coverage is not complete, or that leaves the set out, retracts nothing. */
export interface LinkAssertion {
  readonly producer: string;
  readonly scope: string;
  readonly factFamily: string;
  readonly relation: LinkRelation;
  readonly peers: readonly SourceItemRef[];
}

/** One answer of a governed read. The Hub allocates its source revision. */
export type TrustedRead =
  | {
      readonly kind: "tracker";
      readonly observation: Omit<TrackerObservation, "sourceRevision">;
      /** The stable repository this item is bound to by a verified source
       * binding. A trusted read without one leaves the item unbound. */
      readonly verifiedRepositoryId?: string;
    }
  | {
      readonly kind: "forge";
      readonly repositoryId: string;
      readonly observation: Omit<ForgeObservation, "sourceRevision">;
    }
  | {
      readonly kind: "ci";
      readonly repositoryId: string;
      readonly observation: Omit<CiObservation, "sourceRevision">;
    };

/** One review thread as a pull's read shows it. No text of it is kept. */
export interface ReadThread {
  readonly threadId: string;
  readonly resolved: boolean;
  /** Whether a person opened it or a program. Left out when that isn't known. */
  readonly raisedBy?: "person" | "automatic";
  /** Oldest first. The first one opened the thread. */
  readonly comments: readonly {
    readonly commentId: string;
    readonly author: string;
    readonly createdAtMs: number;
    /** The head it was written on, by its review. Null when GitHub names none. */
    readonly headSha: string | null;
  }[];
}

/** Read-only census from the trusted tracker. An unread list has no children field. */
export interface EpicWorkEvidence {
  readonly summary: string;
  readonly complete: boolean;
  readonly retryAtMs?: number;
  readonly children?: readonly {
    readonly namespace: string;
    readonly issueId: string;
  }[];
}

/** `unlisted`: the source states a priority that has no rank here. `unread`:
 * nobody could look, or knew where. `no-field`: the repository names no field
 * for it, so its labels alone state one. `unchecked`: it has no rank, and nobody knew
 * what the configuration lists. `listed:` and a name: one that it lists. */
export type PriorityGap =
  | "unlisted"
  | "unread"
  | "no-field"
  | "unchecked"
  | `${typeof LISTED_PRIORITY}${string}`;
/** Before a listed name, in the spelling of the configuration. */
export const LISTED_PRIORITY = "listed:";

/** Every answer about one target, committed together. */
export interface TrustedReadCommit {
  readonly captured: CapturedTarget;
  /** The source's own update time, or 0 when it reports none. With no answer
   * in `reads`, when the read was made. */
  readonly sourceUpdatedAtMs: number;
  readonly coverage: SourceCoverage;
  /** Up to 100 answers, all resolving to the captured target. The answers for
   * a commit are its complete current check set, and only there can a complete
   * read find none. */
  readonly reads: readonly TrustedRead[];
  readonly links?: readonly LinkAssertion[];
  readonly pullReadiness?: PullReadinessFacts;
  readonly readinessRequestAtMs?: number | null;
  /** Every review thread of the pull, or null when the read missed a part or
   * a review is still being written. */
  readonly reviewThreads?: readonly ReadThread[] | null;
  /** Those that a review which was not read whole does show whole. */
  readonly reviewThreadsShown?: readonly ReadThread[];
  /** When the first thing this read rests on expires. An approval it confirms
   * lives no longer than that, nor than ten minutes from its observation. */
  readonly evidenceExpiresAtMs?: number;
  readonly epicWork?: EpicWorkEvidence;
  /** The tracker's own issue type, null when the issue has none; left out
   * when the read did not ask for it. */
  readonly issueType?: string | null;
  /** The read asked for the native type and could not see it. */
  readonly issueTypeUnread?: true;
  /** Why a priority of null is not the source's own word that there is none.
   * Null when it is, left out when the read did not decide. */
  readonly priorityGap?: PriorityGap | null;
  /** The pull may close more issues than `links` names. */
  readonly closingUnread?: true;
  /** The open pulls that the issue itself says close it, null when that list
   * is not whole. */
  readonly closedBy?: readonly ClosingPull[] | null;
  /** Those that a list which is not whole does show. */
  readonly closedByShown?: readonly ClosingPull[];
}

/** A pull by the forge's id of its repository and its number. */
export type ClosingPull = readonly [repositoryId: string, number: number];

/** A direct read that proved an item absent of which no row is kept. */
export interface TrustedAbsence {
  /** Captured before that read. */
  readonly captured: CapturedTarget;
  /** When the read confirmed the absence. */
  readonly verifiedAtMs: number;
}

/** A target whose trusted read is due. */
export interface PendingSourceRefresh extends SourceTarget {
  /** The hold its last failed attempt named, which has ended. Null when that
   * attempt named none, or when nobody tried since the newest change. */
  readonly holdUntilAtMs: number | null;
}

/** Why a target's facts could not be refreshed. Closed: never free text. */
export const COVERAGE_GAP_REASONS = [
  "unreachable",
  "server-fault",
  "breaker-open",
  "budget-exhausted",
  "budget-unavailable",
  "quota-wait",
  "local-contention",
  "reservation-unknown",
  "store-unavailable",
  "key-unregistered",
  "deadline-passed",
  "cancelled",
  "access-missing",
  "not-visible",
  "outside-scope",
  "scope-unverified",
  "invalid-reply",
  "incomplete-read",
  "source-moved",
  "stale-evidence",
  "defect",
] as const;
export type CoverageGapReason = (typeof COVERAGE_GAP_REASONS)[number];

/** Failures that happen before any request leaves the Hub, unless the read
 * says otherwise. */
export const UNSENT_READ_REASONS: ReadonlySet<CoverageGapReason> = new Set([
  "budget-exhausted",
  "budget-unavailable",
  "breaker-open",
  "key-unregistered",
  "local-contention",
  "outside-scope",
  "reservation-unknown",
  "scope-unverified",
  "store-unavailable",
]);

/** A target nobody could read, or a whole scope (`inventoryTarget`) whose scan
 * failed. */
export interface CoverageGap extends SourceTarget {
  readonly reason: CoverageGapReason;
  readonly holdUntilAtMs: number | null;
  readonly observedAtMs: number;
}

/** A gap to write. With `watermark` it holds only while no newer delivery has
 * moved the target's fence past it. */
export interface CoverageGapWrite extends CoverageGap {
  readonly watermark?: number;
  /** The last full readiness send, null if unsent, or false for an ordinary pull read. */
  readonly readinessRequestAtMs?: number | null | false;
  /** Whether the failed read actually sent a request. False when the budget
   * refused it before sending. */
  readonly sent?: boolean;
}

export type FieldPresence = "absent" | "null" | "empty" | "value";

/** The revision that decided one fact family of an item. */
export interface FamilyRevision {
  readonly revision: number;
  readonly trust: SourceTrust;
  readonly coverage: SourceCoverage;
}

/** The forge's reported decision for one exact comparison. */
export interface SourceItemApproval {
  readonly decision: string;
  readonly baseRef: string;
  readonly coverage: SourceCoverage;
  readonly sourceRevision: number;
  readonly observedAtMs: number;
  /** Null unless a trusted read confirmed the decision for this comparison. */
  readonly expiresAtMs: number | null;
}

/** The comparison and requirements an approval is about to be used for. */
export interface ApprovalUse extends SourceItemRef {
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRef: string;
  /** Null when the forge reported none. */
  readonly requirementsDigest: string | null;
  /** The Hub's clock at the moment of use. */
  readonly nowMs: number;
}

/** A confirmed decision that is still evidence for exactly one use. */
export interface LiveApproval
  extends Omit<ApprovalUse, "nowMs" | keyof SourceItemRef> {
  readonly decision: string;
  readonly coverage: SourceCoverage;
  readonly sourceRevision: number;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}

export interface SourceItemView extends SourceItemRef {
  readonly kind: "issue" | "pull";
  /** The verified stable repository, or null while the item is unbound. */
  readonly repositoryId: string | null;
  readonly evidenceRevision: number;
  /** `stale-unverified` once a complete scan did not see the item and no
   * direct read has settled whether it still exists. */
  readonly verification: "current" | "stale-unverified";
  /** Coverage of the item's history; `unknown` when none was ever recorded. */
  readonly historyCoverage: SourceCoverage;
  readonly families: Readonly<Record<string, FamilyRevision>>;
  /** Presence by field name; a field no source ever reported is `absent`. */
  readonly presence: Readonly<Record<string, FieldPresence>>;
  readonly state: string | null;
  readonly workflow: string | null;
  readonly issueKey: string | null;
  readonly prNumber: number | null;
  readonly title: string | null;
  readonly closedAtMs: number | null;
  readonly priority: number | null;
  readonly epicId: string | null;
  /** The tracker's own issue type, when the last read that asked found one. */
  readonly issueType?: string;
  /** The last read that asked for the native type could not see it. */
  readonly issueTypeUnread?: true;
  readonly epicWorkSummary?: string;
  readonly epicWorkRetryAtMs?: number;
  /** All stable repositories whose child facts prove the epic's work complete. */
  readonly epicWorkCompleteIn?: readonly string[];
  readonly parentId: string | null;
  readonly parentIssueRef?: IssueDependencyRef;
  readonly assignee: string | null;
  readonly assigneeId: string | null;
  readonly assignees: readonly string[];
  readonly author: string | null;
  readonly isDraft: boolean | null;
  readonly commentCount: number | null;
  readonly unresolvedThreadCount: number | null;
  readonly mergeableState: string | null;
  /** Null with presence `empty` when a trusted read found no check at all. */
  readonly ciStatus: string | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  readonly headSha: string | null;
  readonly baseSha: string | null;
  readonly readinessExpiresAtMs: number | null;
  readonly approval: SourceItemApproval | null;
  readonly labels: readonly string[];
  readonly requestedReviewers: readonly string[];
}

export interface BoundItemsQuery {
  /** Stable IDs of the repositories whose bindings are verified now. */
  readonly repositoryIds: readonly string[];
  readonly limit: number;
  /** The last item key of the previous page. */
  readonly after?: string;
}

export interface BoundItems {
  readonly items: readonly SourceItemView[];
  /** Bound items over every page. */
  readonly total: number;
}

export interface LinkProducer {
  readonly producer: string;
  readonly scope: string;
  readonly factFamily: string;
  readonly sourceRevision: number;
}

/** One relationship between two items, whoever asserted it. */
export interface SourceLink {
  readonly relation: LinkRelation;
  /** `outgoing` runs from the requested item to the peer. `links` has no
   * direction, so an assertion from both ends is one link, `both`. */
  readonly direction: "outgoing" | "incoming" | "both";
  readonly peer: SourceItemRef;
  readonly producers: readonly LinkProducer[];
}

/** What a scan enumerates: one tracker namespace, or a repository's pulls. */
export type InventoryScope =
  | { readonly kind: "issues"; readonly namespace: string | null }
  | { readonly kind: "pulls" };

export interface InventoryScanStart {
  readonly partition: string;
  readonly scope: InventoryScope;
  readonly scanBoundaryId: string;
  readonly grantRevision: number;
  readonly nowMs: number;
  /** Whether a later part may go on with it after an interruption. */
  readonly resumable?: boolean;
}

/** What a resumable scan still has to do. In the step `scope` it lists the
 * scope and asks about the rows it missed, from the item after `after` on. In
 * the step `open` it reads the open items, from the page at `cursor` and there
 * from the item after `after` on. */
export interface InventoryRest {
  readonly step: "scope" | "open";
  readonly cursor: string | null;
  readonly after: string | null;
}

/** An interrupted scan, and the cursor of the page that it did not get yet. */
export interface UnfinishedInventoryScan {
  readonly scan: InventoryScan;
  readonly rest: InventoryRest;
  readonly next: string | null;
}

export interface InventoryScan {
  readonly partition: string;
  readonly scope: InventoryScope;
  readonly scanBoundaryId: string;
  readonly grantRevision: number;
  /** The connector's host that may fill it. Null for the Hub's own scan. */
  readonly issuedTo: string | null;
  /** Every item decided before the scan started has a lower evidence revision. */
  readonly baselineEvidenceRevision: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly pagesReceived: number;
  readonly totalPages: number | null;
  readonly complete: boolean;
  readonly completedAtMs: number | null;
  /** What is left to do to the rows a complete scan missed. One write takes a
   * bounded part, and `settleInventoryScan` does the rest. */
  readonly settling: InventorySettling | null;
  /** Null for a scan that is done, and for one that no other part goes on with. */
  readonly rest: InventoryRest | null;
}

/** Mark the missed rows, or remove them as a signed snapshot says. */
export type InventorySettling = "mark" | "remove";

export interface InventoryPage {
  readonly partition: string;
  readonly scanBoundaryId: string;
  readonly grantRevision: number;
  /** Strictly contiguous from 1. */
  readonly pageSeq: number;
  /** Required on the last page, where it equals `pageSeq`. */
  readonly totalPages?: number;
  readonly complete: boolean;
  /** At most 500 of the source's own IDs inside the scope: the `itemId` of an
   * issue, or the decimal number of a pull. */
  readonly presentIds: readonly string[];
  /** The source's cursor of the page after this one, for a resumable scan. */
  readonly next?: string | null;
  readonly nowMs: number;
}

export interface ConnectorScanStart
  extends Omit<InventoryScanStart, "nowMs" | "resumable"> {
  /** The source and scope as the grant names them, for the reply. */
  readonly source: {
    readonly sourceInstanceId: string;
    readonly scope: string;
  };
}

export interface ConnectorInventoryPage
  extends Omit<InventoryPage, "nowMs" | "next"> {
  /** What the provider signed about the whole enumeration. The caller has
   * verified the signature, so the rows it leaves out are gone. */
  readonly snapshot?: {
    readonly baselineEvidenceRevision: number;
    readonly pageChainDigest: string;
  };
}

/** A row a complete scan did not see. Only a direct read can confirm it. */
export interface InventoryCandidate extends SourceItemRef {
  readonly target: string;
  /** The source's own ID, in the form `presentIds` uses. */
  readonly sourceId: string;
  readonly evidenceRevision: number;
}

export interface InventoryDeletion extends SourceItemRef {
  readonly scanBoundaryId: string;
  readonly grantRevision: number;
  /** Captured before the direct read that found the item absent. */
  readonly captured: CapturedTarget;
  /** When that read confirmed the absence. */
  readonly verifiedAtMs: number;
  readonly nowMs: number;
}
