// Scope: whether a pull request that the Hub's work opened gets another round of
// repair, and what that one round answers. The facts come from one moment of
// the database, so the offer and the claim can each decide it again.
import {
  headChecks,
  type PullCheck,
  type PullReadinessFacts,
  type ReviewPoint,
} from "../core/pull-readiness.ts";

/** After this many rounds a person takes over. */
export const MAX_ROUNDS = 5;
/** So do this many rounds in a row that left the head where it was. */
const MAX_IDLE_ROUNDS = 2;
/** The most that one work order can name. */
const MAX_POINTS = 50;
const MAX_CHECKS = 64;

/** What one round is bound to and answers. An offer keeps it, so it never
 * changes while the round runs. */
export interface DriveRound {
  readonly task: "review.respond" | "ci.repair";
  readonly repo: string;
  readonly prNumber: number;
  readonly branch: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseBranch?: string;
  readonly points: readonly ReviewPoint[];
  readonly checks: readonly Pick<PullCheck, "id" | "name" | "app">[];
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
  /** An attempt on the pull request or on the work that opened it is open. */
  readonly working: boolean;
  /** Nobody knows yet how an effect of theirs ended. */
  readonly unsettled: boolean;
  /** Absent without a complete and recent read of this very comparison. */
  readonly readiness?: PullReadinessFacts;
  /** The highest revision of each point that a reply of Jig's answers. */
  readonly answered: ReadonlyMap<string, number>;
  /** The head that each earlier round was bound to, oldest first. */
  readonly rounds: readonly string[];
}

export type RoundWait =
  | "working"
  | "unsettled"
  | "evidence"
  | "checks"
  | "reviewer";
export type RoundDecision =
  /** Nothing asks for a round, or nobody may start one. */
  | { readonly kind: "none" }
  | { readonly kind: "wait"; readonly reason: RoundWait }
  | {
      readonly kind: "person";
      readonly reason: "round-limit" | "no-progress";
    }
  | { readonly kind: "round"; readonly round: DriveRound };

const NONE: RoundDecision = { kind: "none" };

/** Why the head is not finished yet. A reviewer may leave a draft alone. */
function unfinished(
  head: NonNullable<ReturnType<typeof headChecks>>,
  isDraft: boolean,
): RoundWait | undefined {
  const { required, reviewers, missing, expectsReviewer } = head;
  if (reviewers.some(({ status }) => status === "pending")) return "reviewer";
  if (missing.length || required.some(({ status }) => status === "pending"))
    return "checks";
  return expectsReviewer && !reviewers.length && !isDraft
    ? "reviewer"
    : undefined;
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

function limitOf({ rounds, pull }: RoundFacts) {
  if (rounds.length >= MAX_ROUNDS) return "round-limit" as const;
  const last = rounds.slice(-MAX_IDLE_ROUNDS);
  return last.length === MAX_IDLE_ROUNDS &&
    last.every((headSha) => headSha === pull.headSha)
    ? ("no-progress" as const)
    : undefined;
}

export function nextRound(facts: RoundFacts): RoundDecision {
  const { isOpen, held, working, unsettled, readiness, answered } = facts;
  if (!isOpen || held) return NONE;
  if (working) return { kind: "wait", reason: "working" };
  if (unsettled) return { kind: "wait", reason: "unsettled" };
  const head = readiness && headChecks(readiness);
  if (!readiness?.points || !head) return { kind: "wait", reason: "evidence" };
  const points = readiness.points
    .filter(({ id, revision }) => revision > (answered.get(id) ?? 0))
    .slice(0, MAX_POINTS);
  const checks = failedChecks(head)
    .slice(0, MAX_CHECKS)
    .map(({ id, name, app }) => ({ id, name, app }));
  if (!points.length && !checks.length) return NONE;
  const reason = unfinished(head, facts.isDraft);
  if (reason) return { kind: "wait", reason };
  const limit = limitOf(facts);
  if (limit) return { kind: "person", reason: limit };
  const task = points.length ? "review.respond" : "ci.repair";
  return { kind: "round", round: { task, ...facts.pull, points, checks } };
}

/** Whether a round that only repairs checks has nothing left to repair,
 * because each of them passed at the same head without it. */
export function repairedItself(
  { task, checks }: DriveRound,
  readiness: PullReadinessFacts,
): boolean {
  if (task !== "ci.repair") return false;
  const required = headChecks(readiness)?.required ?? [];
  return checks.every(({ name, app }) => {
    const now = required.filter(
      (check) => check.name === name && check.app === app,
    );
    return now.length > 0 && now.every(({ status }) => status === "passed");
  });
}
