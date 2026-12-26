// Scope: how far the expiry of old work has come. Some of that evidence has to
// stay, and a look at each such row at every step would take longer the more of
// them there are. The place is kept in memory: every old row up to it has to
// stay. A Hub that starts again looks at them once more.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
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

/** The earliest stored evidence that may have stayed for this fact: the runs
 * above it, and the other claims of its charge. */
function stayedFor(
  tx: Queries,
  { eventId, parentRunId }: Evidence,
): number | null {
  const times: (bigint | null)[] = [];
  if (parentRunId !== null)
    times.push(
      first<{ at: bigint | null }>(
        tx,
        sql`WITH RECURSIVE above(run) AS (
            VALUES(${parentRunId})
            UNION SELECT o.parent_id FROM above CROSS JOIN observation AS o INDEXED BY observation_run
              ON o.p='work' AND o.run_id=above.run WHERE o.parent_id IS NOT NULL)
          SELECT min(${countedSql}) AS at FROM above CROSS JOIN observation AS o INDEXED BY observation_run
            ON o.p='work' AND o.run_id=above.run`,
      )?.at ?? null,
    );
  const event = eventId.startsWith('["charge",')
    ? parseStoredJson(eventId)
    : undefined;
  if (Array.isArray(event)) {
    const stem = canonicalJson(event.slice(0, 4)).slice(0, -1);
    times.push(
      first<{ at: bigint | null }>(
        tx,
        sql`SELECT min(${countedSql}) AS at FROM observation AS o INDEXED BY observation_event
          WHERE o.p='work' AND o.event_id>=${`${stem},`} AND o.event_id<${`${stem}-`}`,
      )?.at ?? null,
    );
  }
  const found = times.flatMap((at) =>
    at === null ? [] : [storedInteger(at, "counted time")],
  );
  return found.length === 0 ? null : Math.min(...found);
}

/** A fact goes with its earlier reports. Old rows may have stayed for one of
 * them, if it is counted at a later time than the fact itself, and for the
 * fact itself if they are a run above it or another claim of its charge. */
export function oldWorkGoes(tx: Queries, fact: Evidence) {
  const expiry = expiries.get(tx);
  if (!expiry) return;
  const at = stayedFor(tx, fact);
  if (at !== null && at <= expiry.after.atMs) expiry.after = startOf(at);
  const { partition, source, eventId, revision } = fact;
  if (revision === 1) return;
  const young = tx.all(
    sql`SELECT 1 FROM observation AS o WHERE o.p=${partition} AND o.source=${source} AND o.event_id=${eventId}
      AND o.revision<${revision} AND COALESCE(o.occurred_ms,o.observed_ms)>=${expiry.beforeMs} LIMIT 1`,
  );
  if (young.length > 0) recheckOldWork(tx);
}
