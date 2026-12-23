/**
 * The framed scope decision a drive parks with when its head crosses
 * `pull_requests.size_budget` after opening (`growth.ts`'s
 * `sizeBudgetStatus`). Offers the same options as the structural-churn park
 * under the registry's `scope` class (falling back to `human-decision` when
 * a custom `autonomy.park_classes` omits `scope`): ship and defer the rest,
 * constrain the scope, or continue. Never a silent defer-all: the drive stops
 * and a person decides. The pass either returns the change under the budget,
 * or parks this decision through `drive-state park-budget`.
 */
import type { ParkedDecision } from "../../../../../../../plugin/shared/decisions/park.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import type { SizeBudgetAck, SizeBudgetOption } from "../status/growth.ts";
import type { ResolutionReceipt } from "./resolution-receipt.ts";

/** The preferred park class for a size-budget crossing (`autonomy.park_classes`). */
export const SIZE_BUDGET_CLASS = "scope";

/**
 * Fallback park class when a custom `autonomy.park_classes` omits `scope`
 * (or policy is unreadable). `human-decision` is always kept by `autonomy.ts`
 * and is never overridden provisionally at `wide` autonomy.
 */
export const SIZE_BUDGET_FALLBACK_CLASS = "human-decision";

const SIZE_BUDGET_KEY_RE = /^size-budget-r[1-9]\d*$/;

const SIZE_BUDGET_QUESTION_RE =
  /at ([0-9a-f]{40}) in round (\d+): (\d+) changed lines against a budget of (\d+)/;

/** The parked key of the size-budget decision at `round`. */
export function sizeBudgetKey(round: number): string {
  return `size-budget-r${round}`;
}

/** Whether `key` is a size-budget crossing park key. */
export function isSizeBudgetKey(key: string): boolean {
  return SIZE_BUDGET_KEY_RE.test(key);
}

/**
 * Resolve the park class for a size-budget crossing against the repository's
 * effective `autonomy.park_classes` (`scope`, or `human-decision` when a
 * custom list omits `scope`).
 */
export function resolveSizeBudgetClass(classes: readonly string[]): string {
  return classes.includes(SIZE_BUDGET_CLASS)
    ? SIZE_BUDGET_CLASS
    : SIZE_BUDGET_FALLBACK_CLASS;
}

/**
 * What holds the drive while a size-budget crossing park stands, whatever
 * work is live, for a `HITL_PARKED` or `PR_CONFLICTING` reason; `null` when
 * there is none.
 */
export function budgetParkReason(
  budgetParked: ReadonlySet<string>,
): string | null {
  if (budgetParked.size === 0) return null;
  const keys = [...budgetParked].sort((a, b) => a.localeCompare(b)).join(", ");
  return `the drive parked on a size-budget crossing (${keys}), which holds the live work until a person answers that decision`;
}

export function sizeBudgetDecision(
  pr: string,
  round: number,
  changedLines: number,
  budget: number,
  head: string,
  parkClass: string = SIZE_BUDGET_CLASS,
): ParkedDecision {
  const excess = changedLines - budget;
  return {
    schema: "parked-decision/v1",
    class: parkClass,
    call: {
      id: "a",
      question: `Pull request #${pr} crossed pull_requests.size_budget at ${head} in round ${round}: ${changedLines} changed lines against a budget of ${budget} (${excess} over); how should the drive go on?`,
      options: [
        {
          id: "defer",
          name: "Ship as is and defer the rest",
          summary:
            "The next pass runs ordinary triage and the decline ladder, defers the confirmed non-blocking findings they leave eligible through the deferral protocol, and lets the drive converge on the pull request as it stands, over the budget (re-arming only if a later push grows further); blocker and high findings keep their ordinary handling.",
          pay: [
            "The change merges over the declared size budget.",
            "The deferred findings wait in the backlog instead of being fixed in this pull request.",
          ],
        },
        {
          id: "narrow",
          name: "Constrain the scope",
          summary:
            "Your note names what this pull request keeps; the next pass reverts or defers the rest, bringing the change back under the size budget, and the drive goes on with the narrower change (re-arming if the next head is still over budget).",
          pay: [
            "A note with your answer naming what stays.",
            "Reverted work comes back in a later pull request if it is still wanted.",
          ],
        },
        {
          id: "continue",
          name: "Continue driving",
          summary: `The drive goes on as it was for this head over pull_requests.size_budget (${budget}); the crossing re-arms on any later head that is still over budget.`,
          pay: [
            "More review rounds, CI runs and agent time on a change over its declared size budget.",
          ],
        },
      ],
      recommended: "narrow",
      why: `The pull request opened under pull_requests.size_budget (${budget}) and its head (${head}) has since crossed it at ${changedLines} changed lines, so the passed change is larger than the change that was planned; removing or deferring the excess brings it back under the declared size budget, while the reachable problem it was opened for is still fixed.`,
    },
    steps: ["Answer the parked decision, then re-arm the drive."],
    alreadyDone: `The drive counted round ${round} and rechecked pull_requests.size_budget at ${head} (${changedLines} changed lines against ${budget}); nothing was pushed for round ${round}.`,
  };
}

function optionOf(raw: string | undefined): SizeBudgetOption {
  if (raw === "defer" || raw === "narrow" || raw === "continue") return raw;
  return "other";
}

function receiptTimeMs(r: ResolutionReceipt): number {
  const resolved = parseMs(r.resolvedAt);
  if (Number.isFinite(resolved)) return resolved;
  const answered = r.answeredAt ? parseMs(r.answeredAt) : Number.NaN;
  return Number.isFinite(answered) ? answered : 0;
}

/**
 * Extract the newest answered size-budget authorization from `resolvedParks`,
 * or `null` when no answered size-budget decision has been recorded.
 */
export function latestSizeBudgetAck(
  resolvedParks: readonly ResolutionReceipt[] | undefined,
): SizeBudgetAck | null {
  if (!resolvedParks || resolvedParks.length === 0) return null;
  const matching = resolvedParks.filter(
    (r) =>
      isSizeBudgetKey(r.key) &&
      r.outcome === "answered" &&
      r.answers.length > 0,
  );
  if (matching.length === 0) return null;
  let newest = matching[0];
  let newestMs = newest ? receiptTimeMs(newest) : -Infinity;
  for (const r of matching.slice(1)) {
    const ms = receiptTimeMs(r);
    if (ms >= newestMs) {
      newest = r;
      newestMs = ms;
    }
  }
  if (newest === undefined) return null;
  const parsed = SIZE_BUDGET_QUESTION_RE.exec(newest.reason);
  if (parsed === null) return null;
  const [, head, roundStr, changedStr, budgetStr] = parsed;
  if (
    head === undefined ||
    roundStr === undefined ||
    changedStr === undefined ||
    budgetStr === undefined
  ) {
    return null;
  }
  const latestAnswer = newest.answers.at(-1);
  return {
    option: optionOf(latestAnswer?.choice?.option),
    round: Number.parseInt(roundStr, 10),
    head,
    changedLines: Number.parseInt(changedStr, 10),
    budget: Number.parseInt(budgetStr, 10),
    at: newest.answeredAt ?? newest.resolvedAt,
  };
}
