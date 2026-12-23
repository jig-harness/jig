/** The oversize decision of `pr-plan`: refuse, or the accepted class and reason. */
import type { PrPolicy } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import {
  type OversizeReasonClass,
  parseOversizeAcceptance,
  reasonClassList,
} from "../../../../../../plugin/shared/drive/size-budget.ts";
import { type Uncounted, uncountedNote } from "./change-size.ts";

export interface OversizeInput {
  changedLines: number;
  baseRef: string;
  uncounted: readonly Uncounted[];
  policy: Pick<PrPolicy, "sizeBudget" | "stacking">;
  acceptOversize: string | null;
  acceptOversizeClass: string | null | undefined;
}

export type OversizeDecision =
  | {
      ok: true;
      acceptedClass: OversizeReasonClass | null;
      acceptedReason: string | null;
    }
  | { ok: false; lines: string[] };

/** Decide an oversize change: refuse without an acceptance, or require a class from the closed list. */
export function decideOversize(input: OversizeInput): OversizeDecision {
  const { changedLines, baseRef, uncounted, policy } = input;
  const over = policy.sizeBudget !== null && changedLines > policy.sizeBudget;
  if (!over) return { ok: true, acceptedClass: null, acceptedReason: null };
  if (input.acceptOversize === null || input.acceptOversize.trim() === "")
    return {
      ok: false,
      lines: [
        `refused: this change is ${changedLines} changed lines against ${baseRef}${uncountedNote(uncounted)}, over pull_requests.size_budget (${policy.sizeBudget}).`,
        policy.stacking === "none"
          ? `Split it into pull requests that each fit and land one after another, or, if it cannot be split, re-run with --accept-oversize "<class>: <reason>" (classes: ${reasonClassList()}) and put the class and reason in the pull request body.`
          : `Split it into a stack (pull_requests.stacking is ${policy.stacking}; re-run with --stack-on for each upper layer), or, if it cannot be split, re-run with --accept-oversize "<class>: <reason>" (classes: ${reasonClassList()}) and put the class and reason in the pull request body.`,
      ],
    };
  const accepted = parseOversizeAcceptance(
    input.acceptOversize,
    input.acceptOversizeClass ?? null,
  );
  if (!accepted.ok)
    return {
      ok: false,
      lines: [
        `refused: ${accepted.reason}.`,
        `Re-run with --accept-oversize "<class>: <reason>", one of ${reasonClassList()}, and put the class and reason in the pull request body.`,
      ],
    };
  return {
    ok: true,
    acceptedClass: accepted.reasonClass,
    acceptedReason: accepted.reason,
  };
}
