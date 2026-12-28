/**
 * A later reviewer's independent recommendation. The reviewer does not own
 * the goal, does not belong to the goal's owning team, and reads the
 * recorded evidence before recommending that a change be retained, revisited
 * or reverted. Because the read-only study reads one local record and
 * consults no directory, reviewer independence is reported as `unverified`
 * when no conflict is detected, never verified. The recommendation is the
 * one the reviewer recorded; the action the verdict alone suggests is
 * reported apart from it. Both are advice to a person: nothing here, and
 * nothing in the study, reverses a change automatically.
 */
import type { Goal, Recommendation, ReviewRecord } from "./handoff.ts";
import type { Status } from "./verdict.ts";

export type IndependenceStatus = "not-independent" | "unverified";

export interface ReviewRecommendation {
  reviewer: string | null;
  /** Declared teams or groups for the reviewer, if recorded. */
  teams: string[];
  /**
   * Whether independence was refuted by the record or remains unverified
   * because no directory was consulted.
   */
  independence: IndependenceStatus;
  evidence: string[];
  recommendation: Recommendation | null;
  /** The action the verdict alone suggests; nobody's judgement. */
  suggested: Recommendation;
  automaticReversal: false;
  problems: string[];
}

export function normalizeIdentity(name: string): string {
  return name
    .replace(/^[@\s]+/, "")
    .trimEnd()
    .toLowerCase();
}

function parseTeams(
  raw: readonly string[] | undefined,
  problems: string[],
): string[] {
  const teams: string[] = [];
  let hasBlank = false;
  for (const item of raw ?? []) {
    const trimmed = item.trim();
    if (normalizeIdentity(trimmed) === "") hasBlank = true;
    else teams.push(trimmed);
  }
  if (hasBlank) problems.push("a reviewer team is empty");
  return teams;
}

/** The action a verdict suggests by itself. */
export function suggestedFor(status: Status): Recommendation {
  if (status === "improved") return "retain";
  if (status === "regressed") return "revert";
  return "revisit";
}

/** Check an independent review of the recorded evidence and name its recommendation. */
export function reviewChange(
  goal: Pick<Goal, "owner">,
  review: ReviewRecord | undefined,
  status: Status,
): ReviewRecommendation {
  if (review === undefined)
    return {
      reviewer: null,
      teams: [],
      independence: "not-independent",
      evidence: [],
      recommendation: null,
      suggested: suggestedFor(status),
      automaticReversal: false,
      problems: ["no independent reviewer recorded"],
    };
  const problems: string[] = [];
  const reviewer = review.reviewer.trim();
  const reviewerId = normalizeIdentity(reviewer);
  if (reviewerId === "") problems.push("the reviewer is missing");
  const teams = parseTeams(review.teams, problems);
  if (
    review.evidence.length === 0 ||
    review.evidence.some((item) => item.trim() === "")
  )
    problems.push("the reviewer gave no evidence");
  const ownerId = normalizeIdentity(goal.owner);
  const matchesOwner =
    reviewerId !== "" && ownerId !== "" && reviewerId === ownerId;
  const matchesOwnerTeam =
    ownerId !== "" && teams.some((team) => normalizeIdentity(team) === ownerId);
  if (matchesOwner)
    problems.push("the reviewer owns the goal and is not independent");
  else if (matchesOwnerTeam)
    problems.push(
      "the reviewer belongs to the goal's owning team and is not independent",
    );
  const independence: IndependenceStatus =
    reviewerId === "" || matchesOwner || matchesOwnerTeam
      ? "not-independent"
      : "unverified";
  if (review.recommendation === undefined)
    problems.push("the reviewer recorded no recommendation");
  return {
    reviewer: reviewerId === "" ? null : reviewer,
    teams,
    independence,
    evidence: [...review.evidence],
    recommendation:
      problems.length === 0 ? (review.recommendation ?? null) : null,
    suggested: suggestedFor(status),
    automaticReversal: false,
    problems,
  };
}
