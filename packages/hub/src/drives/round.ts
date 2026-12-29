// Scope: whether a pull request that the Hub looks after gets another round of
// repair, and what that one round answers. The facts come from one moment of
// the database, so the offer and the claim can each decide it again.
import { checkProvider } from "../core/check-provider.ts";
import {
  headChecks,
  isSameCheck,
  type PullCheck,
  type PullReadinessFacts,
  type ReviewPoint,
  supersedes,
} from "../core/pull-readiness.ts";

/** After this many rounds that resolve a conflict, or this many that answer a
 * review or checks, a person takes over. */
export const MAX_ROUNDS = 5;
/** So do this many rounds in a row that left the head where it was. */
const MAX_IDLE_ROUNDS = 2;
/** The most that one work order can name. */
const MAX_POINTS = 50;
const MAX_CHECKS = 64;

/** What one round is bound to and answers. An offer keeps it, so it never
 * changes while the round runs. */
export interface DriveRound {
  readonly task: "conflict.resolve" | "review.respond" | "ci.repair";
  readonly repo: string;
  readonly prNumber: number;
  readonly branch: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseBranch?: string;
  /** The older base commit GitHub compared against when the conflict was read. */
  readonly comparedBaseSha?: string;
  readonly points: readonly ReviewPoint[];
  /** With when each began: a retried commit status keeps its ID. */
  readonly checks: readonly Pick<
    PullCheck,
    "id" | "name" | "app" | "startedAtMs"
  >[];
}

export interface RoundFacts {
  readonly pull: Pick<
    DriveRound,
    "repo" | "prNumber" | "branch" | "headSha" | "baseSha" | "baseBranch"
  >;
  readonly isOpen: boolean;
  readonly isDraft: boolean;
  /** Held or stopped by a person, or by its label. */
  readonly held: boolean;
  /** The earlier dispatcher line may still work on it. */
  readonly elsewhere: boolean;
  /** An attempt on the pull request or on the work that opened it is open. */
  readonly working: boolean;
  /** Nobody knows yet how an effect of theirs ended. */
  readonly unsettled: boolean;
  /** Absent without a complete and recent read of this very comparison. */
  readonly readiness?: PullReadinessFacts;
  /** The highest revision of each point that a reply of Jig's answers. */
  readonly answered: ReadonlyMap<string, number>;
  /** The failed checks of the base commit's newest completed run that the Hub
   * observed, each with the provider that ran it. They count only where the
   * read of the pull request shows no completed run on the base. */
  readonly baseFailedChecks?: readonly {
    readonly provider: string;
    readonly name: string;
  }[];
  /** A person asked for one round beyond the limits. */
  readonly oneMore?: boolean;
  /** A host already checked this head and compared base and found no conflict. */
  readonly conflictCleared?: boolean;
  /** What each earlier round was bound to, oldest first, and the failed
   * checks its agent found outside the change. */
  readonly rounds: readonly (Pick<DriveRound, "task" | "headSha" | "baseSha"> &
    Partial<Pick<DriveRound, "checks">> & {
      readonly unrelatedChecks?: readonly string[];
    })[];
}

export type RoundWait =
  | "working"
  | "unsettled"
  | RepairReadWait
  | "reviewer-silent"
  | "earlier-line"
  | StandingWait;

export type RepairReadWait = "evidence" | "checks" | "reviewer";

/** The waits that only a change from outside ends. */
export type StandingWait =
  | "base-red"
  | "unrelated-check"
  | "comparison-refused"
  | "conflict-gone";

/** The run of a check that a pull request waits for. */
export type StandingCheck = Pick<
  PullCheck,
  "id" | "name" | "app" | "startedAtMs"
>;

export type RoundDecision =
  /** Nothing asks for a round, or nobody may start one. */
  | { readonly kind: "none" }
  | { readonly kind: "wait"; readonly reason: RoundWait }
  | {
      readonly kind: "person";
      /** `refused-at-source` says that hosts keep finding the pull request held
       * or closed, which the Hub's own reads do not show. */
      readonly reason: "round-limit" | "no-progress" | "refused-at-source";
    }
  | {
      readonly kind: "person";
      readonly reason: "wait-expired";
      readonly waitingFor: RepairReadWait;
      readonly deadlineAtMs: number;
    }
  | {
      readonly kind: "person";
      readonly reason: "wait-expired";
      readonly waitingFor: StandingWait;
      readonly deadlineAtMs: number;
      readonly baseBranch: string | null;
      /** The checks that waited so long. Pull requests that wait for the same
       * check of a base branch share its deadline, that of the first one. */
      readonly checks: readonly {
        readonly name: string;
        readonly app: string | null;
        readonly sharedDeadlineAtMs: number;
      }[];
    }
  | { readonly kind: "round"; readonly round: DriveRound };

const NONE: RoundDecision = { kind: "none" };

/** An offer and its claim both check the lifetime of the permission that
 * qualified a comment, even when the rest of the pull read is still fresh. */
export function reviewEvidenceAt(
  readiness: PullReadinessFacts,
  nowMs: number,
): PullReadinessFacts {
  const { points, reviewPermissionPoints } = readiness;
  if (!points || !reviewPermissionPoints?.length) return readiness;
  const current = new Map(points.map((point) => [point.id, point]));
  let skipped = readiness.reviewPermissionSkipped;
  for (const { id, revision, expiresAtMs } of reviewPermissionPoints) {
    if (expiresAtMs <= nowMs) skipped = true;
    else current.set(id, { id, revision });
  }
  return {
    ...readiness,
    points: [...current.values()].sort((one, other) =>
      one.id < other.id ? -1 : 1,
    ),
    ...(skipped ? { reviewPermissionSkipped: true } : {}),
  };
}

/** Why the head is not finished yet. A reviewer may leave a draft alone. */
function unfinished(
  head: NonNullable<ReturnType<typeof headChecks>>,
  isDraft: boolean,
): RepairReadWait | undefined {
  const { required, reviewers, missing, expectsReviewer } = head;
  if (reviewers.some(({ status }) => status === "pending")) return "reviewer";
  if (missing.length || required.some(({ status }) => status === "pending"))
    return "checks";
  return expectsReviewer && !reviewers.length && !isDraft
    ? "reviewer"
    : undefined;
}

/** The base commit GitHub's CONFLICTING answer compared against, if any. */
export function conflictBase(r: PullReadinessFacts | undefined, tip: string) {
  if (r?.mergeable === "CONFLICTING") return tip;
  const prior = r?.mergeable === "UNKNOWN" ? r.earlierComparison : undefined;
  return prior?.mergeable === "CONFLICTING" ? prior.baseRefOid : undefined;
}

const isMergeable = (r: PullReadinessFacts | undefined) =>
  r?.mergeable === "MERGEABLE" ||
  (r?.mergeable === "UNKNOWN" &&
    r.earlierComparison?.mergeable === "MERGEABLE");

/** Whether a review of this head came from the configured reviewer, once none of
 * its checks is pending. Its own word for this head settles it. Where the policy
 * asks for none, only a check that passed does, since a red one may have been
 * cancelled. Without a reviewer, nobody can tell whether a person has more to
 * say, so their comments wait for the checks. */
const isReviewIn = (
  { reviewers }: NonNullable<ReturnType<typeof headChecks>>,
  { policy, reviewedHead }: PullReadinessFacts,
) =>
  reviewedHead &&
  reviewers.some(
    ({ reviewSkipped, status }) =>
      !reviewSkipped && (policy?.reviewWitness || status === "passed"),
  );

/** A conflict can be repaired before checks exist. Otherwise wait for the
 * head's evidence and checks even when no review point or failure is known yet.
 * `reviewed` says that only checks are missing: open review points need not wait
 * for them, and anything else does. */
export function roundReadiness(
  readiness: PullReadinessFacts | undefined,
  isDraft: boolean,
  conflictCleared = false,
) {
  const base = conflictBase(readiness, "");
  if (readiness?.policy && base !== undefined && !conflictCleared)
    return { kind: "conflict" as const, comparedBaseSha: base || undefined };
  const head = readiness && headChecks(readiness);
  const mergeable = isMergeable(readiness) || (base != null && conflictCleared);
  if (!readiness?.points || !head || !mergeable)
    return { kind: "wait", reason: "evidence" } as const;
  const reason = unfinished(
    head,
    isDraft && readiness.policy?.reviewerReviewsDrafts !== true,
  );
  const { points } = readiness;
  if (!reason) return { kind: "ready", head, points } as const;
  return reason === "checks" && isReviewIn(head, readiness)
    ? ({ kind: "reviewed", head, points } as const)
    : ({ kind: "wait", reason } as const);
}

/** A required review of this head is still missing, even if its check ended. */
export function awaitsReviewWitness(
  readiness: PullReadinessFacts | undefined,
  isDraft: boolean,
): boolean {
  const policy = readiness?.policy;
  return (
    policy?.reviewWitness != null &&
    readiness?.reviewedHead === false &&
    (!isDraft || policy.reviewerReviewsDrafts === true)
  );
}

/** The required checks that ended red. The reviewer's own check is answered
 * through its threads. */
const failedChecks = ({
  required,
  reviewers,
}: NonNullable<ReturnType<typeof headChecks>>) =>
  required.filter(
    (check) => check.status === "failed" && !reviewers.includes(check),
  );

/** Whether an earlier round's agent found this very run on the head outside the
 * change. A retry is judged again: a check run then has a new ID, and a commit
 * status, which keeps its ID, a new time. */
const isDeclared = (
  { pull, rounds }: RoundFacts,
  { id, name, app, startedAtMs }: PullCheck,
): boolean =>
  rounds.some(
    ({ headSha, checks = [], unrelatedChecks = [] }) =>
      headSha === pull.headSha &&
      checks.some(
        (check) =>
          check.id === id &&
          check.name === name &&
          check.app === app &&
          check.startedAtMs === startedAtMs,
      ) &&
      // When apps share a name, suppress the group only if every entry was named.
      unrelatedChecks.filter((named) => named === name).length >=
        checks.filter((check) => check.name === name).length,
  );

/** Whether the check also fails on the base. Only the same name from the same
 * app counts, so a check that may be another one stays for a round. */
function isRedOnBase(facts: RoundFacts, check: PullCheck): boolean {
  const { readiness } = facts;
  if (readiness?.baseChecks === null) return false;
  const runs = readiness?.baseChecks?.filter((base) =>
    isSameCheck(base, check),
  );
  const completed = runs?.filter(({ status }) => status !== "pending") ?? [];
  if (completed.length)
    return completed
      .filter((run) => !completed.some((other) => supersedes(other, run)))
      .every(({ status }) => status === "failed");
  if (runs?.length === 0) return false;
  // An observation names no app for a custom provider.
  const provider = checkProvider(check.app);
  return (
    provider !== "custom" &&
    (facts.baseFailedChecks ?? []).some(
      (base) => base.name === check.name && base.provider === provider,
    )
  );
}

/** The failed checks that keep the pull request waiting for this reason, or
 * undefined while no read says how its checks ended. */
export function standingChecks(
  facts: RoundFacts,
  reason: Exclude<StandingWait, "comparison-refused" | "conflict-gone">,
): readonly StandingCheck[] | undefined {
  const head = facts.readiness && headChecks(facts.readiness);
  if (!head) return undefined;
  return failedChecks(head)
    .filter((check) =>
      reason === "base-red"
        ? isRedOnBase(facts, check)
        : isDeclared(facts, check),
    )
    .map(({ id, name, app, startedAtMs }) => ({ id, name, app, startedAtMs }));
}

/** How many of these rounds do the same kind of work as `task`. A busy base
 * then cannot use up the rounds that a review still needs. */
export const roundsLike = (
  task: DriveRound["task"],
  rounds: RoundFacts["rounds"],
) =>
  rounds.filter(
    (round) =>
      (round.task === "conflict.resolve") === (task === "conflict.resolve"),
  ).length;

/** Every round counts toward a first limit, so a busy base cannot start them
 * without end. A conflict round that a newer base overtook left the head as it
 * was through no fault of its own, so it does not count as idle. */
function limitOf(
  { rounds, pull, oneMore }: RoundFacts,
  task: DriveRound["task"],
) {
  if (oneMore) return undefined;
  if (roundsLike(task, rounds) >= MAX_ROUNDS) return "round-limit" as const;
  const last = rounds.slice(-MAX_IDLE_ROUNDS);
  return last.length === MAX_IDLE_ROUNDS &&
    last.every(
      ({ task, headSha, baseSha }) =>
        headSha === pull.headSha &&
        (task !== "conflict.resolve" || baseSha === pull.baseSha),
    )
    ? ("no-progress" as const)
    : undefined;
}

/** What has to end before anything else may push to the pull request. */
function occupied({
  working,
  unsettled,
  elsewhere,
}: RoundFacts): RoundWait | undefined {
  if (working) return "working";
  if (unsettled) return "unsettled";
  return elsewhere ? "earlier-line" : undefined;
}

/** A round that resolves the conflict, unless the rounds for it are used up. */
function conflictRound(facts: RoundFacts, compared?: string): RoundDecision {
  const limit = limitOf(facts, "conflict.resolve");
  return limit
    ? { kind: "person", reason: limit }
    : {
        kind: "round",
        round: {
          task: "conflict.resolve",
          ...facts.pull,
          ...(compared ? { comparedBaseSha: compared } : {}),
          points: [],
          checks: [],
        },
      };
}

/** The points that no reply of Jig's answers at their revision yet. */
const openPoints = (
  points: readonly ReviewPoint[],
  answered: RoundFacts["answered"],
) =>
  points
    .filter(({ id, revision }) => revision > (answered.get(id) ?? 0))
    .slice(0, MAX_POINTS);

type ReadForRepair = Extract<
  ReturnType<typeof roundReadiness>,
  { kind: "ready" | "reviewed" }
>;

/** What a read asks a round to address before repair limits apply. While checks
 * still run, the failed ones are those that failed so far. */
export function outstandingRoundWork(
  read: ReadForRepair,
  answered: RoundFacts["answered"],
) {
  return {
    points: openPoints(read.points, answered),
    failed: failedChecks(read.head),
  };
}

/** A review response may carry failed checks without deciding whether it
 * caused them. A repair at its limit still waits if every check is excluded. */
function roundWithChecks(
  facts: RoundFacts,
  points: readonly ReviewPoint[],
  failed: readonly PullCheck[],
): RoundDecision {
  const task = points.length ? "review.respond" : "ci.repair";
  const limit = limitOf(facts, task);
  const canRepair = (check: PullCheck) =>
    !isDeclared(facts, check) && !isRedOnBase(facts, check);
  if (limit && (points.length || failed.some(canRepair)))
    return { kind: "person", reason: limit };
  const eligible = points.length ? failed : failed.filter(canRepair);
  if (!points.length && !eligible.length)
    return {
      kind: "wait",
      reason: failed.some((check) => isRedOnBase(facts, check))
        ? "base-red"
        : "unrelated-check",
    };
  const checks = eligible
    .slice(0, MAX_CHECKS)
    .map(({ id, name, app, startedAtMs }) => ({ id, name, app, startedAtMs }));
  return { kind: "round", round: { task, ...facts.pull, points, checks } };
}

export function nextRound(facts: RoundFacts): RoundDecision {
  const { isOpen, held, readiness, answered } = facts;
  if (!isOpen || held) return NONE;
  const other = occupied(facts);
  if (other) return { kind: "wait", reason: other };
  const read = roundReadiness(readiness, facts.isDraft, facts.conflictCleared);
  if (read.kind === "wait") return read;
  if (read.kind === "conflict")
    return conflictRound(facts, read.comparedBaseSha);
  const { points, failed } = outstandingRoundWork(read, answered);
  if (read.kind === "reviewed" && !points.length)
    return { kind: "wait", reason: "checks" };
  if (!points.length && !failed.length)
    return awaitsReviewWitness(readiness, facts.isDraft)
      ? { kind: "wait", reason: "reviewer" }
      : readiness?.mergeable === "CONFLICTING"
        ? { kind: "wait", reason: "conflict-gone" }
        : NONE;
  return roundWithChecks(facts, points, failed);
}

/** How long a taken-over pull request keeps its place while a read lapsed or a
 * wait has stood, since the next read may show a round that a connected host
 * can claim. */
export const REPAIR_READ_BOUND_MS = 3_600_000;

/** Why a taken-over pull request holds one of the bounded repair places. */
export type RepairPlace = "attempt" | "checks" | "round" | "read";

/** Why more work on the pull request may still come by itself: an attempt
 * runs, a check of its head is running, a round is due and a connected
 * host's grant lets one be claimed, or it waits and the wait is young enough
 * that the next read may show a round. A required check that has not appeared
 * is such a wait, since nothing shows that it will ever start. Without
 * `served`, a due round and a wait hold nothing, since no host can claim a
 * round there.
 * `waitSinceMs` is when the current round wait started, or 0 when no wait
 * can hold a place. */
export function repairPlace(
  facts: RoundFacts,
  decision: RoundDecision,
  waitSinceMs: number,
  nowMs: number,
  served: boolean,
): RepairPlace | undefined {
  if (facts.working) return "attempt";
  if (!facts.isOpen || facts.held || decision.kind === "person")
    return undefined;
  const head = facts.readiness && headChecks(facts.readiness);
  if (
    head &&
    [...head.required, ...head.reviewers].some(
      ({ status }) => status === "pending",
    )
  )
    return "checks";
  if (decision.kind === "round") return served ? "round" : undefined;
  if (
    served &&
    decision.kind === "wait" &&
    waitSinceMs > 0 &&
    nowMs - waitSinceMs < REPAIR_READ_BOUND_MS
  )
    return "read";
  return undefined;
}

/** Whether a round has nothing left to repair: the forge can merge the same two
 * commits after all, or each of the checks it only repairs passed without it. */
export function repairedItself(
  { task, checks }: DriveRound,
  readiness: PullReadinessFacts,
): boolean {
  if (task === "conflict.resolve") return readiness.mergeable === "MERGEABLE";
  if (task !== "ci.repair") return false;
  const required = headChecks(readiness)?.required ?? [];
  return checks.every(({ name, app }) => {
    const now = required.filter(
      (check) => check.name === name && check.app === app,
    );
    return now.length > 0 && now.every(({ status }) => status === "passed");
  });
}
