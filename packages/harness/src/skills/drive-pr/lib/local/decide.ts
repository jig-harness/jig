/**
 * The level-1 loop's decision: from one read of the pull request, the next
 * round task, a wait, or an end.
 *
 * Precedence is conflict, then CI, then review. A conflicting pull request
 * has no merge result for CI to test, and every check and review position is
 * relative to a head the conflict repair replaces. A red head comes before
 * review because a review fix made on a failing head is re-checked once CI is
 * repaired, while a CI repair rarely moves a reviewer's thread.
 */
import type { OrderKind } from "../round-tasks/orders.ts";
import type { PrView } from "./forge.ts";

export type Decision =
  | { kind: "ended"; why: "merged" | "closed" }
  | { kind: "converged" }
  | { kind: "wait"; why: string }
  | { kind: "task"; task: OrderKind; targets: string[] };

export function decide(view: PrView): Decision {
  if (view.state === "MERGED") return { kind: "ended", why: "merged" };
  if (view.state === "CLOSED") return { kind: "ended", why: "closed" };
  if (view.mergeable === "CONFLICTING")
    return { kind: "task", task: "conflict.resolve", targets: [view.baseSha] };
  if (view.mergeable === "UNKNOWN")
    return { kind: "wait", why: "the forge is still computing mergeability" };
  if (view.failedChecks.length > 0)
    return {
      kind: "task",
      task: "ci.repair",
      targets: view.failedChecks
        .map((c) => c.checkName)
        .sort((left, right) => {
          if (left === right) return 0;
          return left < right ? -1 : 1;
        }),
    };
  if (view.pendingChecks.length > 0)
    return {
      kind: "wait",
      why: `checks pending: ${view.pendingChecks.join(", ")}`,
    };
  if (view.threads.length > 0)
    return {
      kind: "task",
      task: "review.respond",
      targets: view.threads.map((t) => `${t.threadId}@${t.threadRevision}`),
    };
  return { kind: "converged" };
}
