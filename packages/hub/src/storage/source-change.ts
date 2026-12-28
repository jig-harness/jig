// Scope: when the source last changed an item, as its confirmations and hints
// say. Finding it reads every such record of the item, one table page each, so
// a viewer's read keeps the answer for the next read while those records stay
// as they were. Whether they did is seen in the primary key alone.
import { type SQL, sql } from "drizzle-orm/sql";
import {
  first,
  isForLists,
  isUnreadableRecord,
  type Queries,
} from "./connection.ts";

const FAMILY_NAMES = ["trusted-confirmation", "connector-hint"] as const;
const FAMILIES = sql.raw(`('${FAMILY_NAMES.join("','")}')`);

/** When the source last changed the item, as one record `e` says, or when the
 * Hub heard of it if the source gave no time. */
const recordMs = sql`COALESCE(NULLIF(json_extract(e.body,'$.sourceUpdatedAtMs'),0),e.occurred_ms)`;

/** The latest of these times. In SQL, for an item aliased `i`. */
const changedMs = sql`(SELECT MAX(${recordMs})
  FROM event_record AS e WHERE e.p=i.p AND e.entity=i.item
    AND e.family IN ${FAMILIES})`;

/** A text stands for a time that damage made unreadable. */
export type ChangeTime = bigint | string | null;
const UNREAD = "unread";

export const isUnreadChange = (at: ChangeTime): at is string =>
  typeof at === "string" || (at !== null && at < 0n);

const MAX_KEPT = 20_000;
type Kept = Map<string, { readonly stamp: string; readonly at: ChangeTime }>;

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
): ChangeTime {
  const read = () =>
    first<{ changed: ChangeTime }>(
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

/** Keep an item's time as the newest, letting go of the eldest beyond the cap.
 * One that can't be read is not kept: a repair leaves the stamp as it is. */
function keep(
  kept: Kept,
  key: string,
  entry: { readonly stamp: string; readonly at: ChangeTime },
) {
  kept.delete(key);
  if (isUnreadChange(entry.at)) return;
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

/** The column `changed` of a list's row read, for an item aliased `i`. A
 * search and a pinned reader leave it out: `changeReader` finds the times. */
export const changeField = (db: Queries, search: unknown): SQL =>
  search !== undefined || keptOf(db)
    ? sql`NULL AS changed`
    : sql`${changedMs} AS changed`;

interface ItemKey {
  readonly p: string;
  readonly item: string;
}
interface StampedRow extends ItemKey {
  readonly instance: string;
  readonly generation: bigint;
  readonly stamp: string | null;
}

/** Of how many items one statement reads the stamps: few at first, then as many
 * as have about `STAMPED_RECORDS`, by the items before them. On a server each
 * statement is a round trip, and each holds the loop until it is done. */
const FEWEST_STAMPED = 32;
const MOST_STAMPED = 200;
const STAMPED_RECORDS = 20_000;
/** Of about how many records one statement reads the bodies. Each may be a page
 * of its own that is not in memory. */
const READ_RECORDS = 500;
/** Where a pinned reader finds how many items it asks for next. */
const NEXT_STAMPED = "next-stamped-items";

/** How a list finds each row's change time when `changeField` left it
 * out, or undefined when the row read has it. It pauses between statements. */
export function* changeReader(
  db: Queries,
  search: unknown,
  rows: readonly ItemKey[],
): Generator<
  void,
  ((partition: string, item: string) => ChangeTime) | undefined
> {
  const kept = keptOf(db);
  if (kept) return yield* keptChanges(db, kept, rows);
  return search === undefined
    ? undefined
    : (partition, item) => sourceChangedAt(db, partition, item);
}

/** The change times of a list's rows: kept where an item's stamp is as it
 * was, and read for the others. */
function* keptChanges(db: Queries, kept: Kept, rows: readonly ItemKey[]) {
  const itemKey = (p: string, item: string) => JSON.stringify([p, item]);
  const found = new Map<string, ChangeTime>();
  for (let start = 0; start < rows.length; ) {
    yield;
    const missing = new Map<string, StampedRow>();
    const asked = rows.slice(start, start + stampedNext(db));
    start += asked.length;
    for (const row of readStamps(db, asked)) {
      // An item without records has no time.
      if (row.stamp === null) continue;
      const known = kept.get(keptKey(row));
      if (known?.stamp === row.stamp) {
        keep(kept, keptKey(row), known);
        found.set(itemKey(row.p, row.item), known.at);
      } else missing.set(itemKey(row.p, row.item), row);
    }
    for (const { p, item, changed } of yield* readInParts(db, [
      ...missing.values(),
    ])) {
      const row = missing.get(itemKey(p, item));
      found.set(itemKey(p, item), changed);
      if (row?.stamp)
        keep(kept, keptKey(row), { stamp: row.stamp, at: changed });
    }
  }
  return (partition: string, item: string) =>
    found.get(itemKey(partition, item)) ?? null;
}

/** The key `stampOf` gives the same item. */
const keptKey = ({ instance, generation, p, item }: StampedRow) =>
  JSON.stringify([instance, String(generation), p, item]);

/** How many records the item has. */
const recordsOf = (row: StampedRow) => Number.parseInt(row.stamp ?? "0", 10);

/** The items in parts of about `READ_RECORDS` records, which a stamp counts.
 * An item with more is a part of its own, which `readLongChange` splits. */
function partsOf(rows: readonly StampedRow[]): StampedRow[][] {
  const parts: StampedRow[][] = [];
  let records = Infinity;
  for (const row of rows) {
    const own = recordsOf(row);
    if (records + own > READ_RECORDS) {
      parts.push([]);
      records = 0;
    }
    parts.at(-1)?.push(row);
    records += own;
  }
  return parts;
}

/** The given items as the table `i`. */
const itemsIn = (rows: readonly ItemKey[]) =>
  sql`(SELECT json_extract(value,'$[0]') AS p,json_extract(value,'$[1]') AS item
    FROM json_each(${JSON.stringify(rows.map(({ p, item }) => [p, item]))})) AS i`;

const stampedNext = (db: Queries) =>
  Number(db.pinned?.get(NEXT_STAMPED) ?? FEWEST_STAMPED);

/** The stamps of the given items, in one statement. */
function readStamps(db: Queries, rows: readonly ItemKey[]) {
  const stamped = db.all<StampedRow>(
    sql`SELECT (SELECT instance_id FROM instance_root WHERE singleton=1) AS instance,
      (SELECT generation FROM instance_root WHERE singleton=1) AS generation,
      i.p,i.item,${changeStamp} AS stamp FROM ${itemsIn(rows)}`,
  );
  const records = stamped.reduce((sum, row) => sum + recordsOf(row), 1);
  const next = Math.floor((STAMPED_RECORDS * rows.length) / records);
  db.pinned?.set(
    NEXT_STAMPED,
    Math.min(MOST_STAMPED, Math.max(FEWEST_STAMPED, next)),
  );
  return stamped;
}

interface ChangedRow extends ItemKey {
  readonly changed: ChangeTime;
}

/** The change times of the given items, in one statement. */
const readChanges = (db: Queries, rows: readonly ItemKey[]) =>
  db.all<ChangedRow>(
    sql`SELECT i.p,i.item,${changedMs} AS changed FROM ${itemsIn(rows)}`,
  );

/** The change times of the given items. A record that does not parse fails the
 * statement for all of them, so in a list each half is read again by itself, with a pause
 * before it, until only the item with that record is without a time. */
function* readApart(
  db: Queries,
  rows: readonly ItemKey[],
): Generator<void, readonly ChangedRow[]> {
  yield;
  try {
    return readChanges(db, rows);
  } catch (error) {
    if (!isForLists(db) || !isUnreadableRecord(error)) throw error;
    db.passOver?.();
  }
  if (rows.length < 2)
    return rows.map(({ p, item }) => ({ p, item, changed: UNREAD }));
  const half = rows.length >> 1;
  return [
    ...(yield* readApart(db, rows.slice(0, half))),
    ...(yield* readApart(db, rows.slice(half))),
  ];
}

/** The change times of the given items, with a pause before each statement. */
function* readInParts(db: Queries, rows: readonly StampedRow[]) {
  const found: ChangedRow[] = [];
  for (const part of partsOf(rows)) {
    const [row] = part;
    if (row && recordsOf(row) > READ_RECORDS)
      found.push(yield* readLongChange(db, row));
    else found.push(...(yield* readApart(db, part)));
  }
  return found;
}

/** The later of two parts' times. A time that damage made a text is above every
 * number, as in one statement, so that the caller refuses it. */
const later = (a: ChangeTime, b: ChangeTime) => {
  const [isText, isOther] = [a, b].map((at) => typeof at === "string");
  if (isText !== isOther) return isText ? a : b;
  return a === null || (b !== null && b > a) ? b : a;
};

/** The change time of one item with many records, `READ_RECORDS` of them in
 * each statement, in the order of the primary key. */
function* readLongChange(
  db: Queries,
  { p, item }: ItemKey,
): Generator<void, ChangedRow> {
  try {
    return { p, item, changed: yield* latestOf(db, { p, item }, recordMs) };
  } catch (error) {
    if (!isForLists(db) || !isUnreadableRecord(error)) throw error;
    db.passOver?.();
    return { p, item, changed: UNREAD };
  }
}

/** When the Hub last heard of an item, by the plain column alone. It places an
 * item in a list whose own change time can't be read. */
export const lastHeard = (db: Queries, key: ItemKey) =>
  latestOf(db, key, sql`e.occurred_ms`);

function* latestOf(
  db: Queries,
  key: ItemKey,
  time: SQL,
): Generator<void, ChangeTime> {
  let latest: ChangeTime = null;
  for (const family of FAMILY_NAMES) {
    let after: bigint | null = -1n;
    while (after !== null) {
      yield;
      const part = readNext(db, key, family, after, time);
      latest = later(latest, part.at);
      after = part.last;
    }
  }
  return latest;
}

/** The latest time of the item's next records after a revision, and the last
 * revision among them, or null when there are none. */
const readNext = (
  db: Queries,
  { p, item }: ItemKey,
  family: string,
  after: bigint,
  time: SQL,
) =>
  first<{ at: ChangeTime; last: bigint | null }>(
    db,
    sql`SELECT MAX(${time}) AS at,MAX(e.revision) AS last FROM (
      SELECT revision,occurred_ms,body FROM event_record
      WHERE p=${p} AND family=${family} AND entity=${item} AND revision>${after}
      ORDER BY revision LIMIT ${READ_RECORDS}) AS e`,
  ) ?? { at: null, last: null };
