/** What makes a need on one line the same need on the next: the question its record, its leave row and its log rows all ask alike. */
import type { LineNeed } from "./dashboard-contract.ts";

/** What identifies a need across ticks. */
export type NeedIdentity = Pick<
  LineNeed,
  "repo" | "target" | "cause" | "covers"
>;

/** The items a need is about: its target, and for a group of releases every item it lists. */
const itemsOf = (n: NeedIdentity): string[] => [n.target, ...(n.covers ?? [])];

/** Whether two needs are about the one target for the one cause. */
export const sameTarget = (a: NeedIdentity, b: NeedIdentity): boolean =>
  a.repo === b.repo && a.target === b.target && a.cause === b.cause;

/** Whether `later` is `earlier` still: the same repository, target and cause, or (a group of releases whose target moved on) the same cause listing an item it did before. */
export function continues(earlier: NeedIdentity, later: NeedIdentity): boolean {
  if (sameTarget(earlier, later)) return true;
  return (
    later.repo === earlier.repo &&
    later.cause === earlier.cause &&
    (earlier.covers ?? []).length > 0 &&
    itemsOf(later).some((item) => itemsOf(earlier).includes(item))
  );
}
