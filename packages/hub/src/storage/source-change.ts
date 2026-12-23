// Scope: when the source last changed an item, as its confirmations and hints
// say. Finding it reads every such record of the item, one table page each, so
// a viewer's read keeps the answer for the next read while those records stay
// as they were. Whether they did is seen in the primary key alone.
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";

const FAMILIES = sql`('trusted-confirmation','connector-hint')`;

/** When the source last changed the item, or when the Hub last heard of it if
 * the source gave no time. In SQL, for an item aliased `i`. */
const changedMs = sql`(SELECT MAX(COALESCE(NULLIF(json_extract(e.body,'$.sourceUpdatedAtMs'),0),e.occurred_ms))
  FROM event_record AS e WHERE e.p=i.p AND e.entity=i.item
    AND e.family IN ${FAMILIES})`;

const MAX_KEPT = 20_000;
type Kept = Map<string, { readonly stamp: string; readonly at: bigint | null }>;

/** Where a pinned reader finds the times kept for its database. One Hub keeps
 * one map: the instance and generation in a key name a database's history
 * only within one Hub, and a process may hold several of them. */
export const KEPT_CHANGES = "kept-change-times";

/** A new, empty store of kept times, for one Hub's readers to share. */
export const keptChangeTimes = (): Kept => new Map();

/** The times kept for this reader's database, or undefined when it keeps none. */
const keptOf = (db: Queries) =>
  db.pinned?.get(KEPT_CHANGES) as Kept | undefined;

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

/** The time `changedMs` gives for one item. A reader with kept times keeps it; any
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
  const kept = keptOf(db);
  if (!kept) return read();
  const now = stampOf(db, partition, item);
  if (!now) return read();
  if (now.empty) return null;
  const known = kept.get(now.key);
  if (known?.stamp === now.stamp) {
    keep(kept, now.key, known);
    return known.at;
  }
  const at = read();
  keep(kept, now.key, { stamp: now.stamp, at });
  return at;
}

/** Keep an item's time as the newest, letting go of the eldest beyond the cap. */
function keep(
  kept: Kept,
  key: string,
  entry: { readonly stamp: string; readonly at: bigint | null },
) {
  kept.delete(key);
  kept.set(key, entry);
  for (const eldest of kept.keys()) {
    if (kept.size <= MAX_KEPT) break;
    kept.delete(eldest);
  }
}

/** What an item's records are now, in the form `stampOf` gives, or NULL when
 * it has none. In SQL, for an item aliased `i`; it reads the primary key only. */
const changeStamp = sql`(SELECT count(*)||':'||max(e.revision)||':'||max(e.rowid)
  FROM event_record AS e WHERE e.p=i.p AND e.family IN ${FAMILIES} AND e.entity=i.item)`;

/** The columns `changed` and `stamp` of a list's row read, for an item
 * aliased `i`. A search reads the few items it keeps one by one afterwards; a
 * pinned reader reads stamps and keeps the times; any other reads the times. */
export function changeColumns(db: Queries, search: unknown): SQL {
  if (search !== undefined) return sql`NULL AS changed,NULL AS stamp`;
  if (!keptOf(db)) return sql`${changedMs} AS changed,NULL AS stamp`;
  return sql`NULL AS changed,${changeStamp} AS stamp`;
}

interface StampedRow {
  readonly p: string;
  readonly item: string;
  readonly stamp: string | null;
}

/** How a list finds each row's change time when `changeColumns` left it
 * out, or undefined when the row read has it. */
export function changeReader(
  db: Queries,
  search: unknown,
  rows: readonly StampedRow[],
): ((partition: string, item: string) => bigint | null) | undefined {
  if (search !== undefined)
    return (partition, item) => sourceChangedAt(db, partition, item);
  const kept = keptOf(db);
  return kept ? keptChanges(db, kept, rows) : undefined;
}

/** The change times of a list's rows: kept where an item's stamp is as it
 * was, and read in one statement for all the others. */
function keptChanges(db: Queries, kept: Kept, rows: readonly StampedRow[]) {
  const root = first<{ instance: string; generation: bigint }>(
    db,
    sql`SELECT instance_id AS instance,generation FROM instance_root WHERE singleton=1`,
  );
  if (!root)
    return (partition: string, item: string) =>
      sourceChangedAt(db, partition, item);
  const keyOf = (partition: string, item: string) =>
    JSON.stringify([root.instance, String(root.generation), partition, item]);
  const { found, missing } = knownChanges(kept, rows, keyOf);
  for (const { p, item, changed } of readChanges(db, [...missing.values()])) {
    const key = keyOf(p, item);
    found.set(key, changed);
    keep(kept, key, { stamp: missing.get(key)?.stamp ?? "", at: changed });
  }
  return (partition: string, item: string) =>
    found.get(keyOf(partition, item)) ?? null;
}

/** The rows whose stamp is as kept, with their times, and the others. A row
 * without records has no time and is in neither. */
function knownChanges(
  kept: Kept,
  rows: readonly StampedRow[],
  keyOf: (partition: string, item: string) => string,
) {
  const found = new Map<string, bigint | null>();
  const missing = new Map<string, StampedRow>();
  for (const row of rows) {
    if (row.stamp === null) continue;
    const key = keyOf(row.p, row.item);
    const known = kept.get(key);
    if (known?.stamp === row.stamp) {
      keep(kept, key, known);
      found.set(key, known.at);
    } else missing.set(key, row);
  }
  return { found, missing };
}

/** The change times of the given items, in one statement. */
function readChanges(db: Queries, rows: readonly StampedRow[]) {
  if (!rows.length) return [];
  const asked = JSON.stringify(rows.map((row) => [row.p, row.item]));
  return db.all<{ p: string; item: string; changed: bigint | null }>(
    sql`SELECT i.p,i.item,${changedMs} AS changed FROM (SELECT json_extract(value,'$[0]') AS p,
      json_extract(value,'$[1]') AS item FROM json_each(${asked})) AS i`,
  );
}
