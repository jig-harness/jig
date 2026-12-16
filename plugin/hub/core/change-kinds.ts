/**
 * The kinds of fact the change feed names
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)),
 * and which kind each world-view fact belongs to.
 *
 * A pull request (`pull:<number>`), a GitHub issue (`issue:<number>`) and
 * a Linear issue (`linear:<id>`) each carry a version: a change to their facts that the hub's copy takes, from
 * a delivery, a re-validation or a sweep, bumps it with the kinds that
 * moved. A repository's listing and a queue's inventory are not targets a
 * subscriber waits on, so they carry none.
 */

import { FILES_FACT } from "./world-files.ts";

/** Every kind, in the order an answer lists them. */
export const CHANGE_KINDS = [
  "head",
  "checks",
  "reviews",
  "comments",
  "labels",
  "state",
] as const;

/** What moved: a push, checks, reviews, comments, labels or the state. */
export type ChangeKind = (typeof CHANGE_KINDS)[number];

const KIND_NAMES: ReadonlySet<string> = new Set(CHANGE_KINDS);

/** Whether `value` names a kind. */
export function isChangeKind(value: unknown): value is ChangeKind {
  return typeof value === "string" && KIND_NAMES.has(value);
}

/**
 * The fingerprint of an active pull request's REST resources: it moves with
 * anything the read saw, so it names a kind only when nothing else moved.
 */
const INVENTORY = "threadInventory";

/** The facts a push moves: the head, and the files changed at it. */
const HEAD_FACTS: ReadonlySet<string> = new Set(["head", FILES_FACT]);

/** A pull request's update time. */
const UPDATED_AT = "updatedAt";

/** The kind a fact belongs to; a fact this list does not know is `state`. */
function factKind(fact: string): ChangeKind {
  if (HEAD_FACTS.has(fact)) return "head";
  if (fact === "labels") return "labels";
  if (fact.startsWith("comment:") || fact === "driveLedgerActivityObserved")
    return "comments";
  if (fact.startsWith("check:") || fact.startsWith("status:")) return "checks";
  if (
    fact.startsWith("review:") ||
    fact.startsWith("thread:") ||
    fact.startsWith("reviewComment:") ||
    fact === "reviewComments" ||
    fact === "reviewCommentsHeld" ||
    fact === INVENTORY
  )
    return "reviews";
  return "state";
}

/** Whether `target` carries a version: a pull request or a tracker issue. */
export function versioned(target: string): boolean {
  return (
    target.startsWith("pull:") ||
    target.startsWith("issue:") ||
    target.startsWith("linear:")
  );
}

/**
 * The kinds that moved when `facts` changed and the write said `moved`
 * moved too, in the answer's order; empty when nothing did.
 */
export function movedKinds(
  facts: readonly string[],
  moved: readonly ChangeKind[] = [],
): ChangeKind[] {
  const kinds = new Set<ChangeKind>(moved);
  // A pull request's update time moves with whatever else changed on it,
  // and names no kind of its own.
  const named = facts.filter(
    (fact) => fact !== INVENTORY && fact !== UPDATED_AT,
  );
  for (const fact of named) kinds.add(factKind(fact));
  if (named.length === 0 && facts.includes(INVENTORY)) kinds.add("reviews");
  return CHANGE_KINDS.filter((kind) => kinds.has(kind));
}

/** Kinds as the change log keeps them: their names, comma-separated. */
export function encodeKinds(kinds: readonly ChangeKind[]): string {
  return kinds.join(",");
}

/** The kinds a change log row names; a name this release does not know is `state`. */
export function decodeKinds(text: string): ChangeKind[] {
  const kinds = new Set<ChangeKind>();
  for (const name of text.split(","))
    if (name !== "") kinds.add(isChangeKind(name) ? name : "state");
  return CHANGE_KINDS.filter((kind) => kinds.has(kind));
}
