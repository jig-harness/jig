// Scope: the one record that stays of a wait that is over. A wait stands
// elsewhere and goes when it ends, so the decision that ends it writes this row.
// Only what no person ends is kept: no host with room, a check, a red base.
import { byCodeUnit } from "../core/source-bindings/checkpoint.ts";
import type { Queries } from "./connection.ts";
import { ofRepository } from "./measurement/boundary.ts";
import {
  coveredBy,
  endedWithPull,
  repositoriesNow,
} from "./measurement/kept-names.ts";
import { keptAfter } from "./measurement/periods.ts";
import { MAX_BINDING } from "./measurement/run-record.ts";
import { canonicalJson } from "./records.ts";
import { appendEvent, ENDED_WAIT } from "./source-events.ts";
import { workIdOf } from "./work-id.ts";

export type EndedReason = "place" | "checks" | "base-red";

/** A wait that stands, and until when that is known without another look. */
export interface OpenWait {
  readonly sinceMs: number;
  readonly untilMs: number;
  /** The last look that found it, where a look speaks for longer than itself. */
  readonly seenMs?: number;
  /** The repositories its work was in so far, where the wait itself says so. */
  readonly names?: readonly string[];
}

/** Whether a look at this time goes on with the wait that an earlier one found.
 * After a longer time nobody knows whether it ended in between. */
export const goesOn = (
  wait: OpenWait | undefined,
  atMs: number,
): wait is OpenWait => wait !== undefined && atMs <= wait.untilMs;

/** Where the work of a wait lies: a pull in its repository's partition, or work
 * by its ID in the work partition. */
export interface Waited {
  readonly partition: string;
  readonly entity: string;
}

const namesOf = (tx: Queries, { partition, entity }: Waited) =>
  partition === "work"
    ? repositoriesNow(tx, [entity])(entity)
    : ofRepository(partition);

/** Each name once. */
export const inOrder = (names: readonly string[]): readonly string[] =>
  [...new Set(names)].sort(byCodeUnit);

/** When a wait ended, and whether this look saw it. A clock that stepped back can
 * show a time at which the wait still stood, or had not begun. */
function endOf(
  { sinceMs, untilMs, seenMs }: OpenWait,
  atMs: number | undefined,
): { readonly endMs: number; readonly isSeen: boolean } {
  const stoodMs = seenMs ?? sinceMs;
  if (atMs !== undefined && atMs < stoodMs)
    return { endMs: stoodMs, isSeen: false };
  return atMs !== undefined && atMs <= untilMs
    ? { endMs: atMs, isSeen: true }
    : { endMs: Math.max(sinceMs, seenMs ?? untilMs), isSeen: false };
}

/** Keep a wait that this look found over. When it was last known too long ago,
 * or nobody saw its end, the row ends there and says so. Nothing stays of a wait
 * that began before a purge of a repository it was in or of its pull request, or
 * so long ago that a row of that time would be gone. */
export function keepEndedWait(
  tx: Queries,
  waited: Waited,
  reason: EndedReason,
  wait: OpenWait,
  nowMs: number,
  isCut = false,
): void {
  const names = inOrder([...(wait.names ?? []), ...namesOf(tx, waited)]);
  const { partition, entity } = waited;
  const workId = workIdOf({ partition, item: entity }) ?? entity;
  if (
    wait.sinceMs <= keptAfter(nowMs) ||
    coveredBy(tx)(names, wait.sinceMs) ||
    endedWithPull(tx, [workId])(workId, wait.sinceMs)
  )
    return;
  const binding = canonicalJson(names);
  const { endMs, isSeen } = endOf(wait, isCut ? undefined : nowMs);
  appendEvent(tx, {
    ...waited,
    family: ENDED_WAIT,
    binding: Buffer.byteLength(binding) <= MAX_BINDING ? binding : "[]",
    occurredAtMs: endMs,
    body: { reason, sinceMs: wait.sinceMs, ...(isSeen ? {} : { cut: true }) },
  });
}
