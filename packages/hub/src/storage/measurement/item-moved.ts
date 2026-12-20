// Scope: the measurements of an issue whose repository changed. An issue can be
// bound to a repository after its history was read, and move to another one
// later. Its totals follow it.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { boundaryKey, boundaryReader, itemKey } from "./boundary.ts";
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
 * `previous` is the one its row held before, undefined when it had no row. */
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
  const bound = typeof previous === "string" ? [previous] : [];
  const before = boundaryReader(tx, [
    [itemKey(partition, item), previous === undefined ? null : bound],
  ]);
  const now = boundaryReader(tx);
  const moved = history.filter(
    (fact) => boundaryKey(before.of(fact)) !== boundaryKey(now.of(fact)),
  );
  // The row says it again, so the repository kept from a deletion has ended.
  if (previous === undefined)
    tx.run(sql`UPDATE observation SET boundary=NULL
      WHERE p=${partition} AND source='tracker-history' AND binding=${item}
        AND boundary IS NOT NULL`);
  for (const fact of moved)
    if (
      isPurged(tx, before.of(fact), countedAt(fact)) ||
      isPurged(tx, now.of(fact), countedAt(fact))
    )
      removeFact(tx, fact);
  evidenceChanged(
    tx,
    partition,
    ["delivery"],
    moved.flatMap((fact) => [changeOf(before, fact), changeOf(now, fact)]),
    nowMs,
  );
}
