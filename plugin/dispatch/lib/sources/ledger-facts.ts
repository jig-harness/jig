import type { PrFacts } from "./ledgers.ts";

/** A pull request's readable head and conflict state, or why either is unavailable. */
export function readFacts({
  head,
  mergeable,
}: PrFacts): { head: string; conflicting: boolean } | { unread: string } {
  if (mergeable === "UNKNOWN")
    return {
      unread: "the forge is still computing whether it conflicts with its base",
    };
  if (mergeable !== "MERGEABLE" && mergeable !== "CONFLICTING")
    return {
      unread: `the forge reports its mergeability as ${String(mergeable)}`,
    };
  if (head === null || head === "")
    return { unread: "the forge reports no head commit for it" };
  return { head, conflicting: mergeable === "CONFLICTING" };
}

/** The pair of heads a stop on a conflict is keyed on, with the pull request's mergeability, or why it cannot be told. */
export function conflictPair(
  forge: PrFacts,
):
  | { facts: { head: string; conflicting: boolean }; base: { oid: string } }
  | { unread: string } {
  const facts = readFacts(forge);
  if ("unread" in facts) return facts;
  const base = forge.base ?? { unreadable: "it was not read" };
  return "unreadable" in base
    ? {
        unread: `the head of its base branch does not read (${base.unreadable})`,
      }
    : { facts, base };
}
