/**
 * Which members of a batch pickup its ended pass's question names. A batch
 * is one launch record for several items; the question it ended on is about
 * the members it names, or about the whole batch when it names none. Both
 * the hold (`actions/pickup-hold.ts`), which releases the members a question
 * is not about, and the plan (`plan-pickups.ts`), which attributes the
 * question, read this one policy.
 */
import { ANY_KEY_SOURCE } from "../../skills/do-item/scripts/lib/tracker/keys.ts";
import { endedQuestion, hostFault } from "./pickup-host-fault.ts";
import { holdsItem } from "./launch-pickups.ts";
import type { ReadRecord } from "./launches.ts";
import { reportQuestion } from "./report-needs.ts";

/**
 * The keys of the members `r`'s question names, in member order: none when
 * it is about the whole batch. `null` when `r` is not a batch of several
 * members or ended on no question.
 */
export function namedMembers(r: ReadRecord): string[] | null {
  const members = r.record.batchItems;
  if (members === undefined || members.length < 2) return null;
  // A host fault is a question about the whole batch, not a named-member
  // question. Keep it on the anchor so its siblings remain held together.
  if (hostFault(r) !== null) return [];
  const asked = endedQuestion(r);
  if (asked === null) return null;
  const question = reportQuestion(r.report, asked);
  const keys = new Set(
    question.toUpperCase().match(new RegExp(ANY_KEY_SOURCE, "gi")),
  );
  return members.map((m) => m.key).filter((key) => keys.has(key.toUpperCase()));
}

/** Whether `r` ended on a question about the whole batch, which names no member. */
export function wholeBatchQuestion(r: ReadRecord): boolean {
  return namedMembers(r)?.length === 0;
}

function heldNamedMembers(r: ReadRecord): string[] {
  return (namedMembers(r) ?? []).filter((key) => holdsItem(r.record, key));
}

/** The named members whose question still holds an unnamed sibling. */
export function waitingOnNamedMembers(r: ReadRecord, item: string): string[] {
  if (namedMembers(r)?.includes(item)) return [];
  return heldNamedMembers(r);
}

/** Once every named member is released, the batch question holds no siblings. */
export function releaseNamedSiblings(
  r: ReadRecord,
  released: string[],
): string[] {
  const named = heldNamedMembers(r);
  if (!named.length || named.some((key) => !released.includes(key)))
    return released;
  const siblings = (r.record.batchItems ?? [])
    .map(({ key }) => key)
    .filter((key) => holdsItem(r.record, key) && !released.includes(key));
  return [...released, ...siblings];
}
