/**
 * A later reviewer's independent recommendation. The reviewer does not own
 * the goal and reads the recorded evidence before recommending that a
 * change be retained, revisited or reverted. The recommendation is advice
 * to a person: nothing here, and nothing in the study, reverses a change
 * automatically.
 */
import type { Goal, ReviewRecord } from "./handoff.ts";
import type { Status } from "./verdict.ts";

export type Recommendation = "retain" | "revisit" | "revert";

export interface ReviewRecommendation {
  reviewer: string | null;
  independent: boolean;
  evidence: string[];
  recommendation: Recommendation | null;
  automaticReversal: false;
  problems: string[];
}

/** What an independent reviewer recommends for a verdict. */
export function recommendationFor(status: Status): Recommendation {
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
      independent: false,
      evidence: [],
      recommendation: null,
      automaticReversal: false,
      problems: ["no independent reviewer recorded"],
    };
  const problems: string[] = [];
  const reviewer = review.reviewer.trim();
  if (reviewer === "") problems.push("the reviewer is missing");
  if (
    review.evidence.length === 0 ||
    review.evidence.some((item) => item.trim() === "")
  )
    problems.push("the reviewer gave no evidence");
  const independent = reviewer !== "" && reviewer !== goal.owner.trim();
  if (reviewer !== "" && !independent)
    problems.push("the reviewer owns the goal and is not independent");
  return {
    reviewer: reviewer === "" ? null : reviewer,
    independent,
    evidence: [...review.evidence],
    recommendation: problems.length === 0 ? recommendationFor(status) : null,
    automaticReversal: false,
    problems,
  };
}
