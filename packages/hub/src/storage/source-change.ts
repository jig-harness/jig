// Scope: when the source last changed an item, as its confirmations and hints
// say. Finding it reads every such record of the item, one table page each, so
// a viewer's read keeps the answer for the next read while those records stay
// as they were. Whether they did is seen in the primary key alone.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";

const FAMILIES = sql`('trusted-confirmation','connector-hint')`;

/** When the source last changed the item, or when the Hub last heard of it if
 * the source gave no time. In SQL, for an item aliased `i`. */
export const changedMs = sql`(SELECT MAX(COALESCE(NULLIF(json_extract(e.body,'$.sourceUpdatedAtMs'),0),e.occurred_ms))
  FROM event_record AS e WHERE e.p=i.p AND e.entity=i.item
    AND e.family IN ${FAMILIES})`;

const MAX_KEPT = 20_000;
const kept = new Map<
  string,
  { readonly stamp: string; readonly at: bigint | null }
>();

/** What the records of an item are now: how many, and the newest revision and
 * row. These records are only ever added, never rewritten, and a new row takes
 * a row number above every row there is, so any record added changes this. A
 * restore takes another generation. Only committed rows count: a reader
 * pinned to one position asks. */
function stampOf(db: Queries, partition: string, item: string) {
  const found = first<{
    instance: string;
    generation: bigint;
    records: bigint;
    revision: bigint | null;
    row: bigint | null;
  }>(
    db,
    sql`SELECT (SELECT instance_id FROM instance_root WHERE singleton=1) AS instance,
      (SELECT generation FROM instance_root WHERE singleton=1) AS generation,
      count(*) AS records,max(revision) AS revision,max(rowid) AS row
      FROM event_record WHERE p=${partition} AND family IN ${FAMILIES} AND entity=${item}`,
  );
  return found
    ? {
        key: JSON.stringify([
          found.instance,
          String(found.generation),
          partition,
          item,
        ]),
        stamp: `${found.records}:${found.revision}:${found.row}`,
        empty: found.records === 0n,
      }
    : undefined;
}

/** The time `changedMs` gives for one item. A pinned reader keeps it; any
 * other connection, which may write and roll back, reads it every time. */
export function sourceChangedAt(
  db: Queries,
  partition: string,
  item: string,
): bigint | null {
  const read = () =>
    first<{ changed: bigint | null }>(
      db,
      sql`SELECT ${changedMs} AS changed FROM (SELECT ${partition} AS p,${item} AS item) AS i`,
    )?.changed ?? null;
  if (!db.pinned) return read();
  const now = stampOf(db, partition, item);
  if (!now) return read();
  if (now.empty) return null;
  const known = kept.get(now.key);
  if (known?.stamp === now.stamp) {
    kept.delete(now.key);
    kept.set(now.key, known);
    return known.at;
  }
  const at = read();
  kept.delete(now.key);
  kept.set(now.key, { stamp: now.stamp, at });
  for (const eldest of kept.keys()) {
    if (kept.size <= MAX_KEPT) break;
    kept.delete(eldest);
  }
  return at;
}

/** Whether a list reads each item's change time after filtering its rows,
 * rather than in the row read: a search reads few items, and a pinned reader
 * keeps the times it read. */
export function changeReadPerItem(db: Queries, search: unknown): boolean {
  return search !== undefined || db.pinned !== undefined;
}
