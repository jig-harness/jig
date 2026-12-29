/**
 * A pickup the repository's start rules refused (`do_item.preflight_command`):
 * the reason its claim printed and the item's `updatedAt` the rules saw,
 * kept in the launch record's `refusal` column beside its `failed` result.
 * The tick holds the item until its `updatedAt` moves past that time
 * (`actions/pickup-hold.ts`).
 *
 * A batch pickup names the members the rules refused, each with its own
 * `updatedAt` and reason (`members`): only those are held, each until its
 * own `updatedAt` moves, and the rest of the batch stays eligible. A record
 * without `members` holds every item of its pickup on the one time. The
 * top-level `reason` and `updatedAt` are the first member's, so a reader
 * that knows no `members` holds the whole batch on that time.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { parseMs } from "../../shared/time.ts";
import { readWaitFor, type WaitFor } from "./wait-for.ts";

/** One batch member the start rules refused. */
export interface RefusedMember {
  key: string;
  reason: string;
  updatedAt: string;
}

export interface PickupRefusal {
  reason: string;
  updatedAt: string;
  /** The members refused, when the pass named them; absent on a record that names none. */
  members?: RefusedMember[];
}

/** The opening of a refusal when the tracker claim landed but its launch note failed. */
export function unnotedClaimReason(launch: string, key: string): string {
  return `the tracker claim of ${key} landed in launch record ${launch}, but the dispatcher could not record it`;
}

/** The opening of a refusal after a sent claim request lost its response. */
export function ambiguousClaimReason(launch: string, key: string): string {
  return `the tracker claim of ${key} may have landed in launch record ${launch}, but the dispatcher could not record it`;
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(parseMs(value));
}

/** One refused member as stored; `null` when it does not read. */
function readMember(
  m: unknown,
  named: ReadonlySet<string>,
): RefusedMember | null {
  if (!isMapping(m)) return null;
  const { key, reason, updatedAt } = m;
  if (typeof key !== "string" || key.trim() === "" || named.has(key))
    return null;
  if (typeof reason !== "string" || !isTime(updatedAt)) return null;
  return { key, reason, updatedAt };
}

/**
 * A row's refused members; `undefined` when it names none, `null` when the
 * list does not read: each member needs its own non-blank key, named once.
 */
function readMembers(value: unknown): RefusedMember[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return null;
  const members: RefusedMember[] = [];
  const named = new Set<string>();
  for (const m of value) {
    const read = readMember(m, named);
    if (read === null) return null;
    named.add(read.key);
    members.push(read);
  }
  return members;
}

/** A row's refusal; `null` when none, or when it does not read. */
export function readRefusal(
  value: string | null | undefined,
): PickupRefusal | null {
  if (value === null || value === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    swallow(error, "a pickup's refusal that does not read is left unknown");
    return null;
  }
  if (
    !isMapping(parsed) ||
    typeof parsed.reason !== "string" ||
    !isTime(parsed.updatedAt)
  )
    return null;
  const members = readMembers(parsed.members);
  if (members === null) return null;
  return {
    reason: parsed.reason,
    updatedAt: parsed.updatedAt,
    ...(members === undefined ? {} : { members }),
  };
}

/**
 * What the refusal says about `item`: the time and reason it is held on, or
 * `null` when the pass named the members it refused and `item` is not one.
 */
export function refusalOf(
  refusal: PickupRefusal,
  item: string,
): { reason: string; updatedAt: string } | null {
  if (refusal.members === undefined) return refusal;
  return refusal.members.find((m) => m.key === item) ?? null;
}

/** The explicitly named state in a claim_from refusal, if this is one. */
export function refusedStartState(reason: string, key: string): string | null {
  const opening = `${key} is in `;
  const start = reason.indexOf(opening);
  if (start < 0) return null;
  const from = start + opening.length;
  const end = reason.indexOf(
    "; do_item.claim_from lets work start only from ",
    from,
  );
  if (end < 0) return null;
  return reason
    .slice(from, end)
    .replace(/(?: \([a-z_, ]+\)|, which maps to no canonical state)$/, "");
}

/** When a `waits` result lets the pass start again, and what it waits for, as the launch row carries them. */
export function waitsOf(row: {
  result?: string | null;
  result_until?: string | null;
  result_wait?: string | null;
}): { waitsUntil?: string; waitsFor?: WaitFor } {
  const until = row.result_until ?? null;
  if (row.result !== "failed") return {};
  const wait = readWaitFor(row.result_wait);
  if (until !== null) return { waitsUntil: until, waitsFor: wait };
  return wait.condition === undefined ? {} : { waitsFor: wait };
}
