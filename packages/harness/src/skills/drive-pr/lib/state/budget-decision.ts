/**
 * The framed scope decision a drive parks with when its head crosses
 * `pull_requests.size_budget` after opening (`growth.ts`'s
 * `sizeBudgetStatus`). Same three ways on as the structural-churn park offers,
 * under the registry's `scope` class: ship and defer the rest, constrain the
 * scope, or continue. Never a silent defer-all: the drive stops and a person
 * decides. The pass either returns the change under the budget, or parks this
 * decision.
 */
import type { ParkedDecision } from "../../../../../../../plugin/shared/decisions/park.ts";

/** The park class for a size-budget crossing (`autonomy.park_classes`). */
export const SIZE_BUDGET_CLASS = "scope";

/** The parked key of the size-budget decision at `round`. */
export function sizeBudgetKey(round: number): string {
  return `size-budget-r${round}`;
}

export function sizeBudgetDecision(
  pr: string,
  round: number,
  changedLines: number,
  budget: number,
): ParkedDecision {
  const excess = changedLines - budget;
  return {
    schema: "parked-decision/v1",
    class: SIZE_BUDGET_CLASS,
    call: {
      id: "a",
      question: `Pull request #${pr} crossed pull_requests.size_budget in round ${round}: ${changedLines} changed lines against a budget of ${budget} (${excess} over); how should the drive go on?`,
      options: [
        {
          id: "defer",
          name: "Ship as is and defer the rest",
          summary:
            "The next pass runs ordinary triage and the decline ladder, defers the confirmed non-blocking findings they leave eligible through the deferral protocol, and lets the drive converge on the pull request as it stands, over the budget; blocker and high findings keep their ordinary handling.",
          pay: [
            "The change merges over the declared size budget.",
            "The deferred findings wait in the backlog instead of being fixed in this pull request.",
          ],
        },
        {
          id: "narrow",
          name: "Constrain the scope",
          summary:
            "Your note names what this pull request keeps; the next pass reverts or defers the rest, bringing the change back under the size budget, and the drive goes on with the narrower change.",
          pay: [
            "A note with your answer naming what stays.",
            "Reverted work comes back in a later pull request if it is still wanted.",
          ],
        },
        {
          id: "continue",
          name: "Continue driving",
          summary: `The drive goes on as it was, over pull_requests.size_budget (${budget}); the crossing is rechecked again each counting round.`,
          pay: [
            "More review rounds, CI runs and agent time on a change over its declared size budget.",
          ],
        },
      ],
      recommended: "narrow",
      why: `The pull request opened under pull_requests.size_budget (${budget}) and its head has since crossed it at ${changedLines} changed lines, so the passed change is larger than the change that was planned; removing or deferring the excess brings it back under the declared size budget, while the reachable problem it was opened for is still fixed.`,
    },
    steps: ["Answer the parked decision, then re-arm the drive."],
    alreadyDone: `The drive counted round ${round} and rechecked pull_requests.size_budget at the head (${changedLines} changed lines against ${budget}); nothing was pushed for round ${round}.`,
  };
}
