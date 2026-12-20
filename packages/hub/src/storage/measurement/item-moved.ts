// Scope: the measurements of an issue whose repository changed. A history is
// recorded before the read that brought it has bound the issue to a repository,
// and an issue can move to another one later. Its totals follow it.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { boundaryReader, itemKey } from "./boundary.ts";
import { isPurged } from "./erased.ts";
import { countedAt, readEvidence } from "./model.ts";
import { changeOf, evidenceChanged } from "./publish.ts";
import { removeFact } from "./retention.ts";

interface BoundItem {
  partition: string;
  item: string;
  columns: { repo?: unknown };
}

/** Count the history of an issue for the repository it belongs to now.
 * `previous` is what its row held before. */
export function itemMoved(
  tx: Queries,
  { partition, item, columns }: BoundItem,
  previous: unknown,
  nowMs: number,
) {
  if (previous === columns.repo) return;
  const history = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='tracker-history' AND o.binding=${item}`,
  );
  const before = boundaryReader(tx, [
    [itemKey(partition, item), typeof previous === "string" ? [previous] : []],
  ]);
  const now = boundaryReader(tx);
  for (const fact of history)
    if (isPurged(tx, now.of(fact), countedAt(fact))) removeFact(tx, fact);
  evidenceChanged(
    tx,
    partition,
    ["delivery"],
    history.flatMap((fact) => [changeOf(before, fact), changeOf(now, fact)]),
    nowMs,
  );
}
