// Scope: types, closed wait-reason codes and policy shapes for the hosted hub's
// pure eligibility evaluator. Uses only type-only imports from the protocol
// contract so the evaluator stays strictly portable across runtimes.
import type {
  DutyOfferTarget,
  WorkOfferedEvent,
  WorkOfferTarget,
} from "@jig/protocol/contract";

/** Ordinary work actions the hub offers through `work.offered`. */
export type WorkActionKind = WorkOfferedEvent["payload"]["actionKind"];

/** Every priority lane, in shortlist order. */
export const PRIORITY_LANES = [
  "urgent",
  "bug-high",
  "core",
  "tactical",
  "peripheral",
  "bug-other",
] as const;
export type PriorityLane = (typeof PRIORITY_LANES)[number];

/** Weighted lanes that share capacity by deficit, in tie-break order. */
export const WEIGHTED_LANES = [
  "core",
  "tactical",
  "peripheral",
  "bug-other",
] as const;
export type WeightedLane = (typeof WEIGHTED_LANES)[number];

/** Priority keys used for overlap patience and expedition (1 urgent..4 low, 0 none). */
export const PATIENCE_KEYS = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const;
export type PatienceKey = (typeof PATIENCE_KEYS)[number];

/** Exclusive resource target serialized by a claimed offer (matches storage/work.ts). */
export type ExclusiveTargetSpec =
  | {
      readonly kind: "branch";
      readonly sourceInstanceId: string;
      readonly repositoryId: string;
      readonly ref: string;
    }
  | {
      readonly kind: "tracker-assignment";
      readonly sourceInstanceId: string;
      readonly workspaceId: string;
      readonly itemId: string;
    };

/** Expected change footprint of a pickup or in-flight work item. */
export interface Footprint {
  readonly known: boolean;
  readonly files: readonly string[];
  readonly dirs: readonly string[];
  readonly areas: readonly string[];
  readonly incomplete?: boolean;
}

export const UNKNOWN_FOOTPRINT: Footprint = {
  known: false,
  files: [],
  dirs: [],
  areas: [],
};

/** Overlap settings per repository (ported from dispatch.overlap at v0.442.5). */
export interface OverlapSettings {
  readonly maxPerFile: number;
  readonly patienceMs: Readonly<Record<PatienceKey, number>>;
  readonly fileRate: number;
  readonly areaRate: number;
  readonly unknownCost: number;
  readonly ignore: readonly string[];
  readonly quietAfterMs: number;
  readonly boundPatienceMs: number;
  readonly expedite: readonly PatienceKey[];
  /** When true, tier-3 (over maxPerFile) candidates are held until promoted or in-flight clears. */
  readonly holdTier3?: boolean;
}

/** One piece of work already in flight in a repository. */
export interface InFlightWork {
  readonly kind: "pull-request" | "pickup";
  readonly ref: string;
  readonly workId?: string;
  readonly linkedItemIds?: readonly string[];
  readonly footprint: Footprint;
  readonly quiet: boolean;
}

/** Durable overlap wait state for one item across evaluations and restarts. */
export interface OverlapWait {
  readonly sinceMs: number;
  readonly tier3SinceMs: number | null;
  readonly promotedMs: number | null;
}

export type OverlapTier = 1 | 2 | 3;

/** Policy for grouping small independent pickups into one work-batch offer. */
export interface BatchPolicy {
  readonly enabled: boolean;
  readonly maxItems: number;
  readonly pointBudget: number;
  readonly sizePoints: Readonly<Record<string, number>>;
  /** Sizes that require a human verdict and never join an automated batch. */
  readonly ownPickupSizes?: readonly string[];
  /** Extra label names beyond the built-in solo flags that keep an item solo. */
  readonly soloFlags?: readonly string[];
}

/** Week allocation charge (in claim order) for priority-lane deficit math. */
export interface WeekCharge {
  readonly claimId: string;
  readonly lane: PriorityLane | "unallocated";
  readonly objective: string | null;
  readonly peripheralShare: number;
  readonly atMs: number;
}

export interface WeekState {
  readonly d0: number;
  readonly charges: readonly WeekCharge[];
}

export interface LaneEpochs {
  readonly startN: Readonly<Partial<Record<WeightedLane, number>>>;
}

export interface ObjectiveSpec {
  readonly id: string;
  readonly lane: "core" | "tactical" | "peripheral";
  readonly share?: number;
}

/** Which work outside every objective starts without a command: all, none,
 * the urgent only, or what carries one of the labels and has at least the
 * priority (1 Urgent to 4 Low). */
export type UnallocatedPolicy =
  | "start"
  | "hold"
  | "hold-unless-urgent"
  | UnallocatedFilter;

export interface UnallocatedFilter {
  readonly labels?: readonly string[];
  readonly priority?: number;
}

export interface RankingPolicy {
  readonly enforce: boolean;
  readonly weights: Readonly<Record<WeightedLane, number | null>>;
  readonly week: WeekState;
  readonly epochs: LaneEpochs;
  readonly objectives?: readonly ObjectiveSpec[];
  readonly unallocatedPolicy?: UnallocatedPolicy;
  /** The order over all repositories only: for each repository, how many
   * starts the Hub made since its last one. */
  readonly startsWaited?: Readonly<Record<string, number>>;
}

/** Repository-level enrollment, pause, red-base, serialization and limits state. */
export interface RepoState {
  readonly repo: string;
  readonly enrolled: boolean;
  readonly coordinatorGranted: boolean;
  /** Unfenced prior writers holding this repository at takeover. */
  readonly unfencedPriorWriters?: readonly string[];
  /** Unsettled inherited effects from a prior writer on this repository. */
  readonly unsettledInheritedEffects?: readonly string[];
  /** Default branch SHA when known (used for pickup baseSha and red-base duty). */
  readonly defaultBranchSha?: string;
  /** True when the default branch CI is red and non-expedited pickups must wait. */
  readonly redBase?: boolean;
  /** True when a red-base-check duty is already open/active for the current SHA. */
  readonly redBaseCheckActive?: boolean;
  /** Repository-level control hold (optional expiry). */
  readonly hold?: boolean;
  readonly holdUntilMs?: number;
  readonly stopped?: boolean;
  /** Stable identities (drive or stage) under a stop; a replacement work ID cannot clear it. */
  readonly stoppedStableIds?: readonly string[];
  /** Repository-level concurrency cap on emitted offers in one evaluation. */
  readonly maxOffers?: number;
  /** Weight for cross-repository fair turn-sharing (default 1). */
  readonly turnWeight?: number;
  /** Change-area catalog globs by area key. */
  readonly areaGlobs?: Readonly<Record<string, readonly string[]>>;
  /** Serialized change-area keys (only one piece of work in flight per area). */
  readonly serializedAreas?: readonly string[];
  /** Non-null when a catalog is configured but serialization facts could not be read. */
  readonly serializedUndecidedReason?: string | null;
  /** Per-file historical conflict rates (overrides overlap.fileRate). */
  readonly fileRates?: Readonly<Record<string, number>>;
  readonly overlap?: Partial<OverlapSettings>;
  readonly batch?: BatchPolicy;
  readonly inFlight?: readonly InFlightWork[];
  readonly ranking?: RankingPolicy;
}

/** Active attempt lease held on a work item. */
export interface ActiveLease {
  readonly attempt: number;
  readonly leaseId: string;
  readonly expiresAtMs: number;
  /** Drain margin after lease expiry before re-offer (default 60_000 ms). */
  readonly drainMarginMs?: number;
}

/** Existing pending offer stored for a work item. */
export interface PendingOfferState {
  readonly offerId: string;
  readonly evaluationGeneration: number;
  readonly evidenceRevision: number;
  readonly expiresAtMs: number;
}

/** Claimed pickup idle/stall state (for stalled pickup detection and retry). */
export interface PickupStallState {
  readonly idleSinceMs: number;
  readonly stalledAfterMs: number;
  readonly retryAllowed: boolean;
  readonly noticeAlreadySent?: boolean;
}

/** Why an issue is never a pickup: an epic is delivered through its
 * sub-issues, a person does a `hitl` issue, and a `manual-ops` step is
 * performed outside the code. */
export type NotForPickupMark = "epic" | "hitl" | "manual-ops";

/** Source + work-partition state for one work item fed to the evaluator. */
export interface WorkItemState {
  readonly workId: string;
  readonly repo: string;
  readonly itemId: string;
  readonly actionKind: WorkActionKind;
  readonly target: WorkOfferTarget;
  readonly state: "ready" | "waiting" | "done";
  readonly evidenceRevision: number;
  /** Last committed evaluation generation for this work item (0 if never evaluated). */
  readonly evaluationGeneration: number;
  /** Optional incoming evaluation generation when checking a late evaluation. */
  readonly incomingEvaluationGeneration?: number;
  /** Optional incoming evidence revision when checking a late evaluation. */
  readonly incomingEvidenceRevision?: number;
  readonly attempt?: number;
  readonly remainingAttempts?: number;
  /** Item IDs or work IDs in the same repo that block this item until `done`. */
  readonly blockedBy?: readonly string[];
  /** Explicit source hold or operator hold. */
  readonly hold?: boolean;
  readonly holdUntilMs?: number;
  /** Carried-over hold from an earlier writer at takeover. */
  readonly carriedHold?: boolean;
  /** Operator stop active on this work item. */
  readonly stopped?: boolean;
  /** A mark that makes the issue no pickup's work, with the label or native
   * type that carries it. */
  readonly notForPickup?: {
    readonly mark: NotForPickupMark;
    readonly label: string;
  };
  /** Stable identity of the drive or stage, kept when the work ID is replaced. */
  readonly stableId?: string;
  /** Pending human question and optional recorded answer. */
  readonly question?: string;
  readonly answer?: string;
  /** True when the hub already asked the current question occurrence. */
  readonly questionAlreadyAsked?: boolean;
  /** True when an unsettled possibly-sent effect blocks this work item. */
  readonly hasUncertainEffect?: boolean;
  /** True when the current `(actionKind, workId, attempt)` effect was already applied. */
  readonly alreadyApplied?: boolean;
  readonly activeLease?: ActiveLease;
  readonly pendingOffer?: PendingOfferState;
  readonly stall?: PickupStallState;
  /** Tracker priority (1 urgent, 2 high, 3 medium, 4 low, 0/undefined none). */
  readonly priority?: number;
  /** The key a person knows it by, when the tracker's item ID says nothing of its age. */
  readonly issueKey?: string;
  readonly size?: string;
  readonly labels?: readonly string[];
  /** Configured change-area key(s) matching this item's labels. */
  readonly areas?: readonly string[];
  readonly epicId?: string;
  readonly epicPosition?: number;
  readonly objectiveId?: string;
  readonly objectiveIndex?: number;
  readonly lane?: PriorityLane | "unallocated" | "excluded";
  readonly batchAllowed?: boolean;
  readonly relaunch?: boolean;
  /** A host stop returned the try of the latest attempt, which a dispatch
   * started, so an unallocated hold does not keep the work waiting. */
  readonly dispatched?: boolean;
  readonly footprint?: Footprint;
  /** Exclusive targets this work item acquires when claimed. */
  readonly exclusiveTargets?: readonly ExclusiveTargetSpec[];
}

/** Currently held exclusive targets (from active attempts or reserved effects). */
export interface HeldExclusiveTarget {
  readonly target: ExclusiveTargetSpec;
  readonly holderWorkId: string;
}

/** Cross-repository turn-sharing state persisted between evaluations. */
export interface TurnState {
  readonly turnIndex: number;
  /** Historical launch ordinals per repository (for weighted van der Corput turns). */
  readonly repoLaunchCount?: Readonly<Record<string, number>>;
}

/** Global limits and timing parameters for one evaluation. */
export interface EvaluationLimits {
  readonly maxOffers?: number;
  readonly offerTtlMs?: number;
  readonly defaultDrainMarginMs?: number;
}

/** Complete pure input to `evaluateEligibility`. */
export interface EligibilityInput {
  readonly nowMs: number;
  readonly hubUp?: boolean;
  readonly fleetState?: "running" | "stopped";
  readonly repos: readonly RepoState[];
  readonly items: readonly WorkItemState[];
  readonly overlapWaits?: Readonly<Record<string, OverlapWait>>;
  readonly heldTargets?: readonly HeldExclusiveTarget[];
  readonly limits?: EvaluationLimits;
  readonly turnState?: TurnState;
  /** Optional host-wide priorities enforcement (interleaves weighted lanes across repos). */
  readonly hostRanking?: RankingPolicy;
}

/** Closed wait reasons explaining why a work item was not offered. */
export type WaitReason =
  | { readonly code: "not-enrolled" }
  | { readonly code: "not-granted" }
  | { readonly code: "hub-down" }
  | { readonly code: "fleet-stopped" }
  | {
      readonly code: "target-paused";
      readonly writers: readonly string[];
      readonly unsettledEffects: readonly string[];
    }
  | { readonly code: "uncertain-effect" }
  | {
      readonly code: "stale-evaluation";
      readonly currentGeneration: number;
      readonly incomingGeneration: number;
    }
  | { readonly code: "completed" }
  | { readonly code: "already-applied" }
  | { readonly code: "not-ready"; readonly sourceState: string }
  | { readonly code: "blocked-by"; readonly blockerIds: readonly string[] }
  | {
      readonly code: "held";
      readonly source: "item" | "carried" | "repo";
      readonly untilMs: number | null;
    }
  | { readonly code: "stopped"; readonly scope: "item" | "repo" }
  | {
      readonly code: "not-for-pickup";
      readonly mark: NotForPickupMark;
      readonly label: string;
    }
  | { readonly code: "red-base" }
  | { readonly code: "missing-base-sha" }
  | { readonly code: "decision-pending"; readonly question: string }
  | {
      readonly code: "active-lease";
      readonly attempt: number;
      readonly releaseAtMs: number;
    }
  | {
      readonly code: "pending-offer";
      readonly offerId: string;
      readonly expiresAtMs: number;
    }
  | { readonly code: "stalled-waiting"; readonly stallAtMs: number }
  | { readonly code: "stalled-notice-pending" }
  | { readonly code: "exclusivity-held"; readonly holderWorkId: string }
  | { readonly code: "budget-exhausted" }
  | { readonly code: "lane-paused"; readonly lane: WeightedLane }
  | { readonly code: "unallocated-held"; readonly detail: string }
  | {
      readonly code: "serialized-hold";
      readonly area: string;
      readonly behind: string;
      readonly unknown: "candidate" | "occupant" | null;
    }
  | { readonly code: "serialized-undecided"; readonly detail: string }
  | {
      readonly code: "overlap-bound";
      readonly boundPath: string;
      readonly boundPaths: readonly string[];
      readonly cost: number;
      readonly promotesAtMs: number;
    }
  | {
      readonly code: "overlap-wait";
      readonly cost: number;
      readonly patienceEndsAtMs: number | null;
    }
  | {
      readonly code: "capacity-limit";
      readonly scope: "repo" | "global";
      readonly stage?: "pickup" | "repair" | "followup" | "review";
    }
  | { readonly code: "batched-with"; readonly leadWorkId: string };

/** One eligible work offer produced by the evaluator. */
export interface EligibleOffer {
  readonly workId: string;
  readonly repo: string;
  readonly actionKind: WorkActionKind;
  readonly target: WorkOfferTarget;
  readonly evidenceRevision: number;
  readonly evaluationGeneration: number;
  readonly expiresAtMs: number;
  readonly attempt: number;
  readonly memberWorkIds: readonly string[];
  readonly exclusiveTargets: readonly ExclusiveTargetSpec[];
  readonly lane: PriorityLane | "unallocated";
  readonly objective: string | null;
  readonly overlapTier: OverlapTier;
  readonly overlapCost: number;
  readonly expedited: boolean;
  readonly reason: string;
}

/** One eligible owner-duty offer (notice, red-base-check, etc.) produced by evaluation. */
export interface EligibleDutyOffer {
  readonly workId: string;
  readonly repo: string;
  readonly dutyKind: DutyOfferTarget["dutyKind"];
  readonly target: DutyOfferTarget;
  readonly evidenceRevision: number;
  readonly evaluationGeneration: number;
  readonly expiresAtMs: number;
  readonly reason: string;
}

/** Status and reasons for every work item not emitted as an offer. */
export interface WaitingItem {
  readonly workId: string;
  readonly repo: string;
  readonly status: "done" | "waiting" | "blocked" | "active" | "batched";
  readonly reasons: readonly WaitReason[];
  readonly nextDeadlineMs: number | null;
}

/** Pure output of `evaluateEligibility`. */
export interface EligibilityResult {
  readonly evaluatedAtMs: number;
  readonly pickupOrder: readonly string[];
  readonly offers: readonly EligibleOffer[];
  readonly duties: readonly EligibleDutyOffer[];
  readonly waiting: readonly WaitingItem[];
  readonly nextWaits: Readonly<Record<string, OverlapWait>>;
  readonly nextTurnState: TurnState;
  readonly nextDeadlineMs: number | null;
}
