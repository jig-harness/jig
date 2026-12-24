// Scope: what the reports of check runs change in the totals. A check is counted
// on the day it was first seen, so reading it again adds nothing.
import type { Queries } from "../connection.ts";
import { type BoundaryReader, boundaryReader } from "./boundary.ts";
import { storedFacts, trimmedFacts } from "./facts.ts";
import { type Change, changeOf, evidenceChanged } from "./publish.ts";
import { checkDigest } from "./samples.ts";

/** What the newest report of one check changes, if it changes anything. */
function changeBy(
  tx: Queries,
  boundaries: BoundaryReader,
  partition: string,
  eventId: string,
): Change | undefined {
  const fact = { partition, source: "ci", eventId };
  const [newest, previous] = storedFacts(tx, fact, "newest-two");
  if (!newest) return undefined;
  const digest = checkDigest(newest);
  // What the report before said has already been counted, or withdrew the day.
  if (previous && checkDigest(previous) === digest) return undefined;
  const [trimmed] = trimmedFacts(tx, fact);
  if (trimmed)
    return trimmed.digest === digest
      ? undefined
      : { atMs: trimmed.countedAtMs, boundary: trimmed.boundary };
  const [first = newest] = storedFacts(tx, fact, "oldest");
  return {
    ...changeOf(boundaries, first),
    move: { adds: newest, removes: previous },
  };
}

/** Follow the stored reports of checks, which came in one read. A connector's
 * report is not counted. */
export function checksReported(
  tx: Queries,
  partition: string,
  eventIds: readonly string[],
  nowMs: number,
) {
  const boundaries = boundaryReader(tx);
  const changes = eventIds
    .filter((eventId) => eventId.startsWith("trusted:"))
    .flatMap((eventId) => changeBy(tx, boundaries, partition, eventId) ?? []);
  evidenceChanged(tx, partition, ["check"], changes, nowMs);
}

export const checkReported = (
  tx: Queries,
  partition: string,
  eventId: string,
  nowMs: number,
) => checksReported(tx, partition, [eventId], nowMs);
