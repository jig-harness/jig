// The merge judgment for one GitHub comparison and its base policy
// read with it. Authority to send a merge is a separate decision.
import type { ForgeObservation } from "@jig/protocol/contract";
import type { EarlierLine } from "@jig/protocol/earlier-line";
import { carriedLabel } from "../../../../plugin/shared/pr-labels/projection.ts";
import type { SeverityFormat } from "../../../../plugin/shared/review-summary/severity.ts";
import type { ChangeAreaFacts } from "./change-areas.ts";

type Pull = Omit<ForgeObservation, "sourceRevision">;
type Review = NonNullable<Pull["approvalEvidence"]>["events"][number];

export const MERGE_REASONS = [
  "evidence",
  "draft",
  "checks",
  "check-failed",
  "threads",
  "findings",
  "review",
  "approval",
  "conflict",
  "changes-requested",
  "behind-base",
  "hold",
  "stop",
  "human-gate",
  "jig-working",
] as const;
export type MergeReason = (typeof MERGE_REASONS)[number];

/** What a read could not see. Each leaves the merge waiting for `evidence`. */
export const UNREAD_FACTS = [
  "comparison",
  "pull",
  "checks",
  "policy",
  "threads",
  "findings",
  "reviews",
  "mergeability",
  "branch-rules",
] as const;
export type UnreadFact = (typeof UNREAD_FACTS)[number];

/** How many failed checks a judgment names. */
export const FAILED_CHECK_NAMES = 20;
/** How many findings a judgment names. */
export const OPEN_FINDING_NAMES = 20;
/** The longest name of one. */
export const OPEN_FINDING_LENGTH = 256;

export interface MergeFileEvidence {
  /** Complete for this comparison, including the old side of renames. */
  readonly paths: readonly string[];
  /** Paths proved regular on both sides where present. */
  readonly regularPaths?: readonly string[];
  /** From the governed read of policy on the default branch. */
  readonly protectedGlobs: readonly string[];
  readonly checkRequired: boolean;
  readonly whenReady?: boolean;
}

export interface MergePolicy {
  readonly dashboardMerge?: Omit<MergeFileEvidence, "paths" | "regularPaths">;
  readonly revision: string | null;
  readonly requiredChecks: readonly string[];
  readonly reviewerApp: string | null;
  readonly reviewerPattern: string | null;
  readonly reviewerSilentPulls?: number;
  readonly reviewerReviewsDrafts?: boolean;
  readonly reviewWitness: {
    readonly mode: "sticky" | "review_object";
    readonly logins: readonly string[];
    readonly requireBot: boolean;
    readonly stickyMarker: string;
    readonly shaMarker: string;
  } | null;
  /** How reviewers write a severity here, beside the built-in ways. */
  readonly severityFormats?: readonly SeverityFormat[];
  readonly holdLabels: readonly string[];
  /** The labels by which a person asks the earlier dispatcher line for a
   * drive. Only where the repository switched its labels on. */
  readonly driveLabels?: readonly string[];
}

export interface PullCheck {
  readonly id: string;
  readonly kind: "CheckRun" | "StatusContext";
  readonly name: string;
  readonly app: string | null;
  readonly required: boolean;
  readonly status: "pending" | "passed" | "failed";
  readonly startedAtMs: number | null;
  readonly completedAtMs?: number;
  readonly reviewSkipped: boolean;
}

/** One run of a check on the base branch's tip. A cancelled run says nothing
 * about the base, so it is no failure there. */
export interface BaseCheck
  extends Pick<PullCheck, "kind" | "name" | "app" | "startedAtMs"> {
  readonly status: PullCheck["status"] | "cancelled";
}

/** Something a reviewer asks for: an unresolved thread, or the text of a change
 * request at the head. The revision is the number of a thread's comments up to
 * the last one of somebody who may ask. */
export interface ReviewPoint {
  readonly id: string;
  readonly revision: number;
}

/** A severe finding of the reviewer that no review thread carries. */
export interface ReviewFinding {
  readonly severity: "blocker" | "high";
  readonly path: string;
  readonly line: string | null;
}

export interface PullFollowupRecords extends EarlierLine {
  /** Digests of vouched comments that carry a Hub publisher's report mark. */
  readonly publisherReports?: readonly string[];
  readonly publisherReportUnproven?: true;
}

export interface PullReadinessFacts {
  readonly headBranch?: {
    readonly name: string;
    readonly repositoryId: string;
  };
  readonly fingerprint?: string;
  /** Null when the governed comparison could not be read in full. */
  readonly changedFiles?: {
    readonly headSha: string;
    readonly baseSha: string;
    readonly paths: readonly string[];
    readonly regularPaths?: readonly string[];
    readonly files?: readonly {
      readonly path: string;
      readonly previousPath?: string;
      readonly additions: number;
      readonly deletions: number;
    }[];
    /** The change areas of these files, as the base commit declares them. */
    readonly areas?: ChangeAreaFacts;
  } | null;
  /** Null when the read could not see all of them. */
  readonly points: readonly ReviewPoint[] | null;
  readonly reviewPermissionPoints?: readonly (ReviewPoint & {
    readonly expiresAtMs: number;
  })[];
  readonly reviewPermissionSkipped?: true;
  readonly policy: MergePolicy | null;
  readonly checks: readonly PullCheck[] | null;
  /** The runs on the base branch's tip of the checks that failed on the head.
   * Null when the read could not see all of them. */
  readonly baseChecks?: readonly BaseCheck[] | null;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  readonly earlierComparison?: {
    readonly mergeable: "MERGEABLE" | "CONFLICTING";
    readonly baseRefOid: string;
  };
  readonly mergeState: string | null;
  readonly threadsComplete: boolean;
  readonly reviewedHead: boolean;
  /** The severe findings of the reviewer's summary of this head that nobody
   * answered. Null when the summary cannot be read, and absent without one. */
  readonly reviewFindings?: readonly ReviewFinding[] | null;
  /** Most recent review witness seen, including a report on a previous head. */
  readonly reviewerReportedAtMs?: number;
  readonly reviewerWitnessComplete?: boolean;
  /** The managed base, as named by the repository's configured or default ref. */
  readonly managedBase?: string;
  /** What the earlier dispatcher line recorded in the comments. Null when they
   * are too many to read, and absent for a pull request of the Hub's own. */
  readonly earlierLine?: PullFollowupRecords | null;
  /** The login of its author, with `[bot]` behind that of an app. Read together
   * with `earlierLine`. */
  readonly author?: string;
  /** The commit that a merge made. Only once GitHub names it. */
  readonly mergeSha?: string;
}

export interface PullJudgment {
  readonly headBranch?: PullReadinessFacts["headBranch"];
  readonly checkDetails?: readonly Pick<
    PullCheck,
    "name" | "required" | "status"
  >[];
  readonly fingerprint?: string;
  readonly changedFiles?: NonNullable<PullReadinessFacts["changedFiles"]>;
  readonly files?: MergeFileEvidence;
  readonly reasons: readonly MergeReason[];
  readonly checks: "queued" | "failed" | "passed" | null;
  /** The failed checks the merge waits for, the first ones by name. */
  readonly failedChecks?: readonly string[];
  readonly readyCheckNote?: readonly string[];
  /** The findings the merge waits for, by severity and place. */
  readonly openFindings?: readonly string[];
  /** What the read could not see, where it leaves the merge state unknown. */
  readonly unread?: readonly UnreadFact[];
}

export function activeReviews(events: readonly Review[]) {
  const active = new Map<string, Review>();
  for (const event of events) {
    if (event.action === "approved" || event.action === "changes-requested")
      active.set(event.reviewerId, event);
    if (event.action === "dismissed") {
      const current = active.get(event.reviewerId);
      if (
        current &&
        "reviewId" in current &&
        current.reviewId === event.reviewId
      )
        active.delete(event.reviewerId);
    }
  }
  return [...active.values()];
}

function reviewsAtHead(pull: Pull): MergeReason[] {
  const evidence = pull.approvalEvidence;
  if (evidence?.coverage !== "complete") return ["evidence"];
  const active = activeReviews(evidence.events);
  const approvals = active.filter((event) => event.action === "approved");
  const requested =
    evidence.forgeDecision === "changes-requested" ||
    active.some((event) => event.action === "changes-requested");
  if (requested) return ["changes-requested"];
  if (evidence.forgeDecision === "unavailable") return ["evidence"];
  if (evidence.forgeDecision === "review-required") return ["approval"];
  if (evidence.forgeDecision !== "approved") return [];
  // The forge decides who qualifies. Require its decision to be backed by
  // reviews of this head, even where branch protection retains older reviews.
  return approvals.length > 0 &&
    approvals.every(
      (review) =>
        "reviewedHeadSha" in review && review.reviewedHeadSha === pull.headSha,
    )
    ? []
    : ["evidence"];
}

/** Whether two runs are of one check: the same name from the same app. */
export const isSameCheck = (
  one: Pick<PullCheck, "kind" | "name" | "app">,
  other: Pick<PullCheck, "kind" | "name" | "app">,
): boolean =>
  one.kind === other.kind && one.app === other.app && one.name === other.name;

/** When order is unknown, both attempts are possible and either can block. */
export function supersedes(
  newer: Omit<BaseCheck, "status">,
  older: Omit<BaseCheck, "status">,
) {
  return (
    isSameCheck(newer, older) &&
    newer.startedAtMs !== null &&
    older.startedAtMs !== null &&
    newer.startedAtMs > older.startedAtMs
  );
}

/** The newest checks of the head that a merge waits for. A required check that
 * GitHub does not show yet is in `missing`. */
export function headChecks({ policy, checks }: PullReadinessFacts) {
  if (!policy || !checks) return undefined;
  const { requiredChecks, reviewerApp, reviewerPattern } = policy;
  const pattern =
    reviewerPattern === null ? null : new RegExp(reviewerPattern, "i");
  const current = checks.filter(
    (check) => !checks.some((other) => supersedes(other, check)),
  );
  const reviewers = current.filter(
    ({ kind, app, name }) =>
      kind === "CheckRun" &&
      (reviewerApp === null || app === reviewerApp) &&
      pattern?.test(name),
  );
  const required = current.filter(
    ({ required, name }) => required || requiredChecks.includes(name),
  );
  const missing = requiredChecks.filter(
    (name) => !required.some((check) => check.name === name),
  );
  const skip = new Set([...required, ...reviewers]);
  const optional = current.filter((c) => !skip.has(c));
  return { required, reviewers, missing, optional, expectsReviewer: !!pattern };
}

/** Whether a required check of the head still runs or has not appeared, leaving
 * aside those of the reviewer. */
export function awaitsChecks(facts: PullReadinessFacts): boolean {
  const head = headChecks(facts);
  const pattern = facts.policy?.reviewerPattern;
  const ofReviewer = pattern == null ? undefined : new RegExp(pattern, "i");
  return (
    !!head &&
    (head.missing.some((name) => !ofReviewer?.test(name)) ||
      head.required.some(
        (check) =>
          check.status === "pending" && !head.reviewers.includes(check),
      ))
  );
}

function checkResult(facts: PullReadinessFacts): PullJudgment["checks"] {
  const head = headChecks(facts);
  if (!head) return null;
  const { required, reviewers, missing, expectsReviewer } = head;
  if ([...required, ...reviewers].some(({ status }) => status === "failed"))
    return "failed";
  if (
    required.some(({ status }) => status === "pending") ||
    missing.length > 0 ||
    (expectsReviewer && !reviewers.length) ||
    reviewers.some(
      ({ status, reviewSkipped }) => status !== "passed" || reviewSkipped,
    )
  )
    return "queued";
  return "passed";
}

/** The names of the failed checks a merge waits for, each once. */
function failedCheckNames(facts: PullReadinessFacts): readonly string[] {
  const head = headChecks(facts);
  const failed = [...(head?.required ?? []), ...(head?.reviewers ?? [])]
    .filter(({ status }) => status === "failed")
    .map(({ name }) => name);
  return [...new Set(failed)].slice(0, FAILED_CHECK_NAMES);
}

/** The reviewer looked at this head, and nobody knows what its summary says. */
const isSummaryUnread = ({ policy, ...facts }: PullReadinessFacts): boolean =>
  !!policy?.reviewWitness && facts.reviewedHead && !facts.reviewFindings;

/** A finding by its severity and place. What it says is the reviewer's text. */
function openFindingNames(facts: PullReadinessFacts): readonly string[] {
  const names = (facts.reviewFindings ?? []).map(({ severity, path, line }) =>
    `${severity} at ${path}${line === null ? "" : `:${line}`}`.slice(
      0,
      OPEN_FINDING_LENGTH,
    ),
  );
  return [...new Set(names)].slice(0, OPEN_FINDING_NAMES);
}

function forgeReasons(
  pull: Pull,
  facts: PullReadinessFacts,
  unread: Set<UnreadFact>,
): MergeReason[] {
  const reasons = reviewsAtHead(pull);
  if (reasons.includes("evidence")) unread.add("reviews");
  if (facts.mergeable === "CONFLICTING") reasons.push("conflict");
  else if (facts.mergeable !== "MERGEABLE") {
    reasons.push("evidence");
    unread.add("mergeability");
  }
  if (facts.mergeState === "BEHIND") reasons.push("behind-base");
  return reasons;
}

/** What this read leaves out of the pull request and its base. */
function addUnread(
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
  unread: Set<UnreadFact>,
) {
  const missing: [UnreadFact, boolean][] = [
    ["comparison", !complete],
    [
      "pull",
      pull.state !== "open" || pull.isDraft === undefined || !pull.pullLabels,
    ],
    ["checks", !facts.checks],
    ["policy", !facts.policy],
    ["findings", isSummaryUnread(facts)],
    [
      "threads",
      !facts.threadsComplete || pull.unresolvedThreadCount === undefined,
    ],
  ];
  for (const [fact, isMissing] of missing) if (isMissing) unread.add(fact);
}

function blockers(
  failedChecks: readonly string[],
  openFindings: readonly string[],
  unread: ReadonlySet<UnreadFact>,
): Pick<PullJudgment, "failedChecks" | "openFindings" | "unread"> {
  return {
    ...(openFindings.length ? { openFindings } : {}),
    ...(failedChecks.length ? { failedChecks } : {}),
    ...(unread.size
      ? { unread: UNREAD_FACTS.filter((fact) => unread.has(fact)) }
      : {}),
  };
}

/** Merge states under which the forge lets it merge now. `UNSTABLE` is a check
 * that is not required and has not passed. */
export const MERGES_NOW = new Set<string | null>([
  "CLEAN",
  "HAS_HOOKS",
  "UNSTABLE",
]);

export function judgePull(
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
): PullJudgment {
  if (pull.state === "merged" || pull.state === "closed")
    return { reasons: [], checks: null };
  const unread = new Set<UnreadFact>();
  const reasons = new Set(forgeReasons(pull, facts, unread));
  const checks = checkResult(facts);
  addUnread(pull, facts, complete, unread);
  if (unread.size) reasons.add("evidence");
  if (pull.isDraft) reasons.add("draft");
  if (pull.unresolvedThreadCount) reasons.add("threads");
  const findings = openFindingNames(facts);
  if (findings.length) reasons.add("findings");
  if (checks === "queued") reasons.add("checks");
  if (checks === "failed") reasons.add("check-failed");
  if (facts.policy?.reviewWitness && !facts.reviewedHead) reasons.add("review");
  if (
    facts.policy?.holdLabels.some(
      (label) => carriedLabel(pull.pullLabels, label) !== undefined,
    )
  )
    reasons.add("hold");
  // The merge state also covers forge rules whose required check hasn't
  // appeared in the rollup yet and rules this read cannot enumerate.
  if (!reasons.size && !MERGES_NOW.has(facts.mergeState)) {
    reasons.add("evidence");
    unread.add("branch-rules");
  }
  return {
    reasons: MERGE_REASONS.filter((reason) => reasons.has(reason)),
    checks,
    ...blockers(
      checks === "failed" ? failedCheckNames(facts) : [],
      findings,
      unread,
    ),
  };
}

export function withWorkControls(
  reasons: readonly MergeReason[],
  controls: readonly string[],
  working: boolean,
): readonly MergeReason[] {
  return MERGE_REASONS.filter(
    (reason) =>
      reasons.includes(reason) ||
      controls.includes(reason) ||
      (working && reason === "jig-working"),
  );
}
