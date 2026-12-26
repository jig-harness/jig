// Scope: how far the expiry of old work has come. Some of that evidence has to
// stay, and a look at each such row at every step would take longer the more of
// them there are. The place is kept in memory: every old row up to it has to
// stay. A Hub that starts again looks at them once more.
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { countedOrder, countedSql, type Evidence } from "./model.ts";

interface Place {
  readonly atMs: number;
  readonly source: string;
  readonly eventId: string;
  readonly revision: number;
}

interface Expiry {
  /** Rows counted before this time are old. */
  readonly beforeMs: number;
  after: Place;
}

/** Before every row that is counted at this time or later. */
const startOf = (atMs: number): Place => ({
  atMs,
  source: "",
  eventId: "",
  revision: 0,
});

/** By the connection that decides. */
const expiries = new WeakMap<Queries, Expiry>();

const place = ({ atMs, source, eventId, revision }: Place) =>
  sql`(${atMs},${source},${eventId},${revision})`;
const PLACE = sql`(${countedSql},o.source,o.event_id,o.revision)`;

/** The next old rows that nobody has looked at. `range` holds these rows and no
 * others. Call `stay` once none of them can go. */
export function nextOldWork(tx: Queries, beforeMs: number, size: number) {
  const held = expiries.get(tx);
  // On another day other evidence is old, so rows that stayed may go.
  const expiry =
    held?.beforeMs === beforeMs ? held : { beforeMs, after: startOf(0) };
  expiries.set(tx, expiry);
  const { after } = expiry;
  const later = sql`COALESCE(o.occurred_ms,o.observed_ms)>=${after.atMs} AND ${PLACE}>${place(after)}`;
  const rows = tx.all<{
    source: string;
    event_id: string;
    revision: bigint;
    at: bigint;
  }>(
    sql`SELECT o.source,o.event_id,o.revision,${countedSql} AS at
      FROM observation AS o INDEXED BY observation_counted
      WHERE o.p='work' AND ${later} AND COALESCE(o.occurred_ms,o.observed_ms)<${beforeMs}
      ${countedOrder} LIMIT ${size}`,
  );
  const row = rows.at(-1);
  if (!row) return undefined;
  const last: Place = {
    atMs: storedInteger(row.at, "counted time"),
    source: row.source,
    eventId: row.event_id,
    revision: storedInteger(row.revision, "observation.revision", 1),
  };
  return {
    range: sql`${later} AND COALESCE(o.occurred_ms,o.observed_ms)<=${last.atMs} AND ${PLACE}<=${place(last)}`,
    isLast: rows.length < size,
    stay() {
      expiry.after = last;
    },
  };
}

/** Evidence of work was stored that is counted at this time. The expiry goes
 * back to it, if it has already passed. */
export function oldWorkAdded(tx: Queries, atMs: number) {
  const expiry = expiries.get(tx);
  if (expiry && atMs <= expiry.after.atMs) expiry.after = startOf(atMs);
}

/** Something that rows may have stayed for is gone: look at all of them. */
export const recheckOldWork = (tx: Queries) => expiries.delete(tx);

/** A fact goes with its earlier reports. Old rows may have stayed for one of
 * them, if it is counted at a later time than the fact itself. */
export function oldWorkGoes(
  tx: Queries,
  { partition, source, eventId, revision }: Evidence,
) {
  const expiry = expiries.get(tx);
  if (!expiry || revision === 1) return;
  const young = tx.all(
    sql`SELECT 1 FROM observation AS o WHERE o.p=${partition} AND o.source=${source} AND o.event_id=${eventId}
      AND o.revision<${revision} AND COALESCE(o.occurred_ms,o.observed_ms)>=${expiry.beforeMs} LIMIT 1`,
  );
  if (young.length > 0) recheckOldWork(tx);
}
