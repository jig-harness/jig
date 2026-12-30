// Scope: the one record that stays of a wait that is over. A wait stands
// elsewhere and goes when it ends, so the decision that ends it writes this row.
// Only what no person ends is kept: no host with room, a check, a red base.
import { byCodeUnit } from "../core/source-bindings/checkpoint.ts";
import type { Queries } from "./connection.ts";
import { ofRepository } from "./measurement/boundary.ts";
import { coveredBy, repositoriesNow } from "./measurement/kept-names.ts";
import { MAX_BINDING } from "./measurement/run-record.ts";
import { canonicalJson } from "./records.ts";
import { appendEvent, ENDED_WAIT } from "./source-events.ts";

export type EndedReason = "place" | "checks" | "base-red";

/** A wait that stands, and until when that is known without another look. */
export interface OpenWait {
  readonly sinceMs: number;
  readonly untilMs: number;
  /** The last look that found it, where a look speaks for longer than itself. */
  readonly seenMs?: number;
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

function namesOf(
  tx: Queries,
  { partition, entity }: Waited,
): readonly string[] {
  const names =
    partition === "work"
      ? repositoriesNow(tx, [entity])(entity)
      : ofRepository(partition);
  return [...new Set(names)].sort(byCodeUnit);
}

/** Keep a wait that this look found over. When it was last known too long ago,
 * or the look can't say when it ended, the row ends there and says so. Nothing
 * stays of a wait that began before a purge of its repository. */
export function keepEndedWait(
  tx: Queries,
  waited: Waited,
  reason: EndedReason,
  wait: OpenWait,
  atMs: number | undefined,
): void {
  const names = namesOf(tx, waited);
  if (coveredBy(tx)(names, wait.sinceMs)) return;
  const binding = canonicalJson(names);
  const isSeen = atMs !== undefined && atMs <= wait.untilMs;
  appendEvent(tx, {
    ...waited,
    family: ENDED_WAIT,
    binding: Buffer.byteLength(binding) <= MAX_BINDING ? binding : "[]",
    occurredAtMs: Math.max(
      wait.sinceMs,
      isSeen ? atMs : (wait.seenMs ?? wait.untilMs),
    ),
    body: { reason, sinceMs: wait.sinceMs, ...(isSeen ? {} : { cut: true }) },
  });
}
