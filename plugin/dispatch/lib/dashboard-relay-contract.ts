/**
 * Relay dashboard contract extensions (step 1): optional fields on
 * `LineSnapshot` and its companion records for Work round/gap/area/interval
 * evidence, Merge ranking & confirmed dependency holds, durable Inbox
 * question/receipt metadata, viewer-scoped aggregate summaries, and Health
 * aggregation.
 *
 * Types only, so `dashboard/` takes no server code with them. Every field
 * attached to version-1 snapshot types stays optional so older version-1
 * snapshots remain readable without migration.
 */
import type { LineLoadGauge, LoadGauge } from "./dashboard-contract.ts";

/** Why an expected observation is absent: silence never becomes `0` or a stall. */
export type EvidenceGapKind =
  | "round-missing"
  | "comments-unread"
  | "threads-unread"
  | "checks-unread"
  | "conflict-unread"
  | "areas-unread"
  | "intervals-unread"
  | "ledger-unread"
  | "priority-unread"
  | "files-unread"
  | "line-counts-unread"
  | "base-unread"
  | "round-window";

/** An explicit missing-evidence gap recorded rather than coercing silence to zero or a stall. */
export interface EvidenceGap {
  kind: EvidenceGapKind;
  /** Review round ordinal this gap applies to; `null` or omitted for work-level gaps. */
  round?: number | null;
  /** Human-readable reason the observation is absent. */
  reason: string;
  /** When the gap was observed (UTC ISO), when known. */
  observedAt?: string;
}

/**
 * Observed evidence for one review round of a pull request.
 * Unread counts serialize as `null` (never `0`) alongside an explicit gap.
 * `buildFailed` and `hasConflict` stay independent so overlapping build
 * failures and merge conflicts never collapse either.
 */
export interface RoundEvidence {
  round: number;
  /** Head commit SHA observed for this round; `null` when unknown. */
  head: string | null;
  /** New review comments observed in this round; `null` when unread (never coerced to `0`). */
  newComments: number | null;
  /** First-observed unresolved thread count for this round; `null` when unsampled. */
  unresolvedThreads: number | null;
  /** When the round/thread observation was recorded (UTC ISO); `null` when unsampled. */
  observedAt: string | null;
  /** Whether required/CI checks failed in this round; `null` when unread. */
  buildFailed: boolean | null;
  /** Whether a merge conflict with base was freshly observed in this round; `null` when unread. */
  hasConflict: boolean | null;
  /** Explicit missing-evidence gaps for this round, when any field is unread. */
  gaps?: EvidenceGap[];
}

/** One matched change area for a piece of work, with its risk/serialization metadata. */
export interface WorkChangeArea {
  /** Area key from the repository's change-area catalog. */
  area: string;
  /** Whether this area carries a high-risk/sensitive designation. */
  highRisk: boolean;
  /** Sensitivity/flag labels declared on the area (for example `security`). */
  flags?: string[];
  /** Whether the catalog serializes changes in this area. */
  serialized?: boolean;
}

/** Kind of structured activity interval for a piece of work. */
export type ActivityIntervalKind =
  | "active"
  | "waiting"
  | "stalled"
  | "review"
  | "ci"
  | "unknown";

/** One structured activity interval observed from governed tick/ledger/launch records. */
export interface ActivityInterval {
  kind: ActivityIntervalKind;
  /** Interval start (UTC ISO). */
  from: string;
  /** Interval end (UTC ISO); `null` while still open. */
  to: string | null;
  /** Elapsed duration in milliseconds; `null` when bounds are incomplete. */
  durationMs: number | null;
  /** Optional factual detail (wait cause, check or phase name). */
  detail?: string;
}

/** Governed work-level evidence attached to a running session or ready candidate. */
export interface WorkEvidence {
  /** Current head commit SHA observed for this work; `null` when none or unread. */
  head: string | null;
  /** When this work's observations were last refreshed (UTC ISO); `null` when unread. */
  observedAt: string | null;
  /** Per-round observations ordered by ascending `round`. */
  rounds: RoundEvidence[];
  /** Explicit missing-evidence gaps at the work or round level. */
  gaps: EvidenceGap[];
  /** Full list of matched change areas with high-risk flags, when read. */
  changeAreas?: WorkChangeArea[];
  /** Total added lines across changed files; `null` when unread. */
  additions?: number | null;
  /** Total deleted lines across changed files; `null` when unread. */
  deletions?: number | null;
  /** Structured activity intervals (active, waiting/stalled, review, CI, unknown). */
  intervals?: ActivityInterval[];
}

/** Normalized issue priority used for Merge ranking suggestions. */
export type IssuePriority =
  | "urgent"
  | "high"
  | "medium"
  | "low"
  | "unset"
  | "unknown";

/**
 * Confirmed downstream dependency hold released by merging a pull request.
 * Distinct from `LineReady.unblocks` (serialized-area PRs) and host-local
 * pickup holds (`LineQueued.pickupHold`).
 */
export interface DependencyHoldRef {
  /** Repository owning the held item (`owner/name`). */
  repo: string;
  /** Held tracker item key (for example `ENG-97` or `#97`). */
  item: string;
  title: string | null;
  url: string | null;
  /** Governed source that confirmed the dependency hold. */
  source: "tracker-blocks" | "epic-plan";
}

/**
 * Hint that another ready pull request targeting the same repository and base
 * branch shares changed files and needs fresh checks after a merge.
 * Never claims a conflict without fresh forge evidence.
 */
export interface SharedFileRecheckHint {
  pr: number;
  head: string;
  sharedFiles: string[];
  /** `true` only when fresh forge evidence at `head` confirms a conflict; `false` otherwise. */
  conflictConfirmed: boolean;
}

/**
 * Governed Merge ranking inputs derived from existing tick/board/catalog/tracker
 * records with no live per-row requests. Ranking suggests merge order only and
 * grants no authority to merge.
 */
export interface MergeRankingEvidence {
  /** Highest priority among linked issues, or `"unknown"` when unread. */
  issuePriority: IssuePriority;
  /** Confirmed downstream dependency holds released by merging this PR (distinct from serialized `LineReady.unblocks` and host-local pickup holds). */
  dependencyHoldsReleased: DependencyHoldRef[];
  /** Changed lines in files matching one or more high-risk areas, counting each file at most once; `null` when file stats are unread. */
  highRiskChangedLines: number | null;
  /** Total changed lines (`additions + deletions`) across changed files; `null` when unread. */
  totalChangedLines: number | null;
  /** Matched change areas with high-risk flags, when read. */
  changeAreas?: WorkChangeArea[];
  /** Target base branch name (for example `main`); `null` when unread. */
  baseBranch: string | null;
  /** Target base commit SHA observed at readiness check; `null` when unread. */
  baseHead: string | null;
  /** Ready candidate head SHA this evidence is bound to. */
  head: string;
  /** When this candidate became ready (UTC ISO). */
  readySince: string;
  /** When this ranking evidence was observed (UTC ISO); `null` when unknown. */
  observedAt: string | null;
  /** Other ready PRs targeting the same `(repo, baseBranch)` that share files to recheck after merge. */
  recheckHints: SharedFileRecheckHint[];
  /** Explicit missing-evidence gaps when any ranking input was unread. */
  gaps?: EvidenceGap[];
}

/** Separate send-submission state (client / act-route side). */
export type AnswerSubmissionState =
  | "not-sent"
  | "pending"
  | "submitted"
  | "failed"
  | "refused"
  | "indeterminate";

/** Separate station-receipt state (dispatcher / station side). */
export type StationReceiptState =
  | "awaiting-receipt"
  | "received"
  | "acted"
  | "held"
  | "refused"
  | "expired";

/** Authenticated actor metadata associated with an Inbox decision or act. */
export interface InboxActorMetadata {
  /** Authenticated viewer/tailnet login when known; `null` otherwise. */
  viewerLogin: string | null;
  /** Forge/tracker login that writes or authored the answer; `null` when unknown. */
  forgeLogin: string | null;
  /** Authenticated device/origin identifier when recorded. */
  device?: string | null;
}

/** Target station and host that receives an Inbox answer. */
export interface InboxReceiver {
  station: "drive" | "followup" | "pickup" | "park";
  /** Canonical address (`<station>@<repo>#<target>`). */
  address: string;
  host?: string | null;
  hostName?: string | null;
}

/** Send-submission tracking for an Inbox answer, separate from station receipt. */
export interface InboxSubmissionStatus {
  state: AnswerSubmissionState;
  at: string | null;
  optionId?: string | null;
  optionName?: string | null;
  optionVersion?: string | null;
  actor?: InboxActorMetadata | null;
  /** Comment URL or act-log reference once submitted. */
  reference?: string | null;
  detail?: string | null;
}

/** Station-receipt tracking for an Inbox answer, separate from send submission. */
export interface InboxReceiptStatus {
  state: StationReceiptState;
  at: string | null;
  outcome?: "done" | "refused" | "held" | "expired" | null;
  actor?: InboxActorMetadata | null;
  detail?: string | null;
}

/** Durable Inbox metadata attached to a `LineDecision`. */
export interface InboxDecisionMetadata {
  /** Durable question identifier stable across snapshot refreshes. */
  questionId: string;
  /** Version/fingerprint of the presented options (changes if options or framing change). */
  optionVersion: string;
  /** Target station and host that will act on the answer. */
  receiver: InboxReceiver;
  /** Authenticated actor metadata when known. */
  actor?: InboxActorMetadata | null;
  /** Supporting factual evidence lines for the decision. */
  evidence: string[];
  /** Send-submission outcome, tracked separately from station receipt. */
  submission: InboxSubmissionStatus;
  /** Station-receipt outcome, tracked separately from send submission. */
  receipt: InboxReceiptStatus;
}

/** Current slot capacity for one host (fresh hosts and owner scope only). */
export interface HostHealthCapacity {
  busySlots: number | null;
  totalSlots: number | null;
  occupancy: number | null;
}

/** Machine load resources for one host (owner scope only). */
export interface HostHealthResources {
  loadFactor: number | null;
  binds: LoadGauge | null;
  gauges?: LineLoadGauge[];
}

/** Per-host entry in `DashboardHealthSummary`. */
export interface HostHealthSummary {
  host: string;
  name: string;
  health: "green" | "stale";
  reportAgeMs: number | null;
  lastReportAt: string | null;
  /** Repositories on this host visible to the viewer. */
  repositories: string[];
  /** `false` when stale or unreadable so stale capacity never enters combined totals. */
  includedInCapacity: boolean;
  /** Present only for fresh hosts under owner/fleet visibility. */
  capacity?: HostHealthCapacity;
  /** Present only under owner/fleet visibility. */
  resources?: HostHealthResources;
}

/** One UTC day bucket in `DashboardHealthSummary.series`. */
export interface HealthDailyBucket {
  /** UTC date (`YYYY-MM-DD`). */
  day: string;
  /** Deduplicated completed merges on this day, keyed by `(repo, pr)`. */
  merges: number;
  /** Pooled raw cycle-time median in ms across deduplicated merges on this day; `null` when none. */
  medianCycleMs: number | null;
  /** Number of raw cycle-time samples pooled for this day. */
  cycleSamples: number;
  /** Stalled outcomes/events observed on this day. */
  stalled: number;
  /** Session occupancy hours observed on this day. */
  occupancyHours: number;
}

/** Server-aggregated Health summary over governed ledger/log/host records. */
export interface DashboardHealthSummary {
  generatedAt: string;
  windowDays: number;
  /** Combined current capacity across fresh hosts only; `null` when viewer lacks owner/fleet visibility. */
  capacity: {
    busySlots: number | null;
    totalSlots: number | null;
    occupancy: number | null;
    includedHosts: string[];
    excludedStaleHosts: string[];
    /** `true` when one or more visible hosts are stale or lack current capacity readings. */
    partialCoverage: boolean;
  } | null;
  /** Deduplicated completed merges across visible repositories, keyed by `(repo, pr)`. */
  merges: {
    total: number;
    /** Pooled raw cycle-time median in ms across all deduplicated merges (never median-of-medians). */
    medianCycleMs: number | null;
    /** Number of raw cycle-time samples pooled. */
    cycleSampleCount: number;
  };
  /** Total stalled events/outcomes in the window. */
  stalled: number;
  /** Total session occupancy hours in the window. */
  occupancyHours: number;
  /** Daily series across `windowDays`, oldest first. */
  series: HealthDailyBucket[];
  /** Per-host health and visibility-scoped capacity/resources. */
  hosts: HostHealthSummary[];
  /** Whether machine/fleet-level resource details are visible to this viewer. */
  fleetResourcesVisible: boolean;
}

/** Viewer-scoped aggregate counts derived strictly from records visible to the viewer. */
export interface LineSummaryCounts {
  sessions: number;
  needs: number;
  ready: number;
  mergeNow: number;
  queue: number;
  repos: number;
  hosts: number;
  openDecisions: number;
}
