// Scope: what a report of a check run changes in the totals. A check is counted
// on the day it was first seen, so reading it again adds nothing.
import type { Queries } from "../connection.ts";
import { boundaryReader } from "./boundary.ts";
import { storedFacts, trimmedFacts } from "./facts.ts";
import { changeOf, evidenceChanged } from "./publish.ts";
import { checkDigest } from "./samples.ts";

/** Follow a stored report of a check. A connector's report is not counted. */
export function checkReported(
  tx: Queries,
  partition: string,
  eventId: string,
  nowMs: number,
) {
  if (!eventId.startsWith("trusted:")) return;
  const fact = { partition, source: "ci", eventId };
  const reports = storedFacts(tx, fact);
  const [newest] = reports;
  const first = reports.at(-1);
  if (!newest || !first) return;
  const [trimmed] = trimmedFacts(tx, fact);
  if (trimmed?.digest === checkDigest(newest)) return;
  const counted = changeOf(boundaryReader(tx), first);
  const change = trimmed
    ? { atMs: trimmed.countedAtMs, boundary: trimmed.boundary }
    : counted;
  evidenceChanged(tx, partition, ["check"], [change], nowMs);
}
