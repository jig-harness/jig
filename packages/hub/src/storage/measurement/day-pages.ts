// Scope: counting a finished day one page of facts at a time, so that a day
// with tens of thousands of them never holds the Hub's loop. The pages stay in
// memory and only the totals of a whole day are stored. A Hub that stops in
// between has stored nothing of the day and counts it again from the start.
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { countedSql } from "./model.ts";
import { DAY_MS } from "./periods.ts";
import { type Openings, openingsOf } from "./samples.ts";
import {
  chargeTotals,
  type FactKey,
  factTotals,
  sumTotals,
  type Total,
} from "./totals.ts";

/** How many stored facts one decision reads the keys of, whatever they are. A
 * run or a claim asks for its relatives one by one, so work has fewer. */
const pageOf = (partition: string) => (partition === "work" ? 25 : 200);

interface Position extends FactKey {
  readonly atMs: number;
}

/** The facts after one position and up to another, in the order of the index on
 * their counted time. An open end is that of the day. */
interface Span {
  readonly after?: Position | undefined;
  readonly through?: Position | undefined;
}

interface CountedPage extends Span {
  readonly totals: ReadonlyMap<string, Total>;
}

/** A day that is being counted. Every fact of it lies in exactly one span,
 * which is either counted or left. */
interface DayPages {
  readonly startMs: number;
  counted: CountedPage[];
  readonly left: Span[];
  /** Read once for the whole day. `cycleUpkeep` compares the merges of a day
   * with their openings again once it is stored. */
  readonly openings: Openings;
}

/** The days being counted, by the connection that decides and by partition. */
const counting = new WeakMap<Queries, Map<string, DayPages>>();

const place = ({ atMs, source, eventId, revision }: Position) =>
  sql`(${atMs},${source},${eventId},${revision})`;
const PLACE = sql`(${countedSql},o.source,o.event_id,o.revision)`;

function keysIn(
  tx: Queries,
  partition: string,
  startMs: number,
  { after, through }: Span,
): Position[] {
  return tx
    .all<{ source: string; event_id: string; revision: bigint; at: bigint }>(
      sql`SELECT o.source,o.event_id,o.revision,${countedSql} AS at
        FROM observation AS o INDEXED BY observation_counted
        WHERE o.p=${partition} AND ${countedSql}>=${after?.atMs ?? startMs}
          AND ${through ? sql`${countedSql}<=${through.atMs} AND ${PLACE}<=${place(through)}` : sql`${countedSql}<${startMs + DAY_MS}`}
          ${after ? sql`AND ${PLACE}>${place(after)}` : sql.empty()}
        ORDER BY ${countedSql},o.source,o.event_id,o.revision LIMIT ${pageOf(partition)}`,
    )
    .map(({ source, event_id, revision, at }) => ({
      source,
      eventId: event_id,
      revision: storedInteger(revision, "observation.revision", 1),
      atMs: storedInteger(at, "counted time"),
    }));
}

/** Count the first page of what is left. A read that fails leaves it there. */
function countPage(tx: Queries, partition: string, day: DayPages) {
  const [span] = day.left;
  if (!span) return;
  const { startMs, openings } = day;
  const keys = keysIn(tx, partition, startMs, span);
  const totals = factTotals(tx, partition, startMs, keys, openings);
  const last = keys.length === pageOf(partition) ? keys.at(-1) : undefined;
  day.left.shift();
  if (last) day.left.unshift({ after: last, through: span.through });
  day.counted.push({
    after: span.after,
    through: last ?? span.through,
    totals,
  });
}

/** Count one more page of a day. Answers its totals once all of it is counted,
 * and again until the day is forgotten, for a decision that was undone. */
export function dayInPages(
  tx: Queries,
  partition: string,
  startMs: number,
): Map<string, Total> | undefined {
  const days = counting.get(tx) ?? new Map<string, DayPages>();
  counting.set(tx, days);
  const held = days.get(partition);
  const day =
    held?.startMs === startMs
      ? held
      : { startMs, counted: [], left: [{}], openings: openingsOf(tx) };
  days.set(partition, day);
  countPage(tx, partition, day);
  if (day.left.length > 0) return undefined;
  return sumTotals([
    ...day.counted.flatMap(({ totals }) => [...totals.values()]),
    ...chargeTotals(tx, partition, startMs),
  ]);
}

/** Something counted at this time changed: count its page again, or every page
 * of its day if the change can move what other facts add. */
export function reopenDay(
  tx: Queries,
  partition: string,
  atMs: number,
  movesOthers: boolean,
) {
  const day = counting.get(tx)?.get(partition);
  if (!day || atMs < day.startMs || atMs >= day.startMs + DAY_MS) return;
  const isTouched = ({ after, through }: Span) =>
    movesOthers ||
    ((!after || after.atMs <= atMs) && (!through || atMs <= through.atMs));
  const { true: touched = [], false: rest = [] } = Object.groupBy(
    day.counted,
    (page) => (isTouched(page) ? "true" : "false"),
  );
  day.counted = rest;
  day.left.push(...touched.map(({ after, through }) => ({ after, through })));
}

/** The day of this partition is stored. */
export const forgetDay = (tx: Queries, partition: string) =>
  counting.get(tx)?.delete(partition);

/** A purge changes what any day may count, so each one starts again. */
export const forgetDays = (tx: Queries) => counting.delete(tx);
