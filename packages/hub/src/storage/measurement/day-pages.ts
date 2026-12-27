// Scope: counting a finished day one page of facts at a time, so that a day
// with tens of thousands of them never holds the Hub's loop. The pages stay in
// memory and only the totals of a whole day are stored. A Hub that stops in
// between has stored nothing of the day and counts it again from the start.
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { countedOrder, countedSql } from "./model.ts";
import { DAY_MS } from "./periods.ts";
import { type Openings, openingsOf } from "./samples.ts";
import {
  chargeTotals,
  type FactKey,
  factTotals,
  sumTotals,
  type Total,
} from "./totals.ts";

/** What the facts that one decision counts may cost together. A run or a claim
 * asks for its relatives one by one, and a merge for the work behind it, so
 * each costs as much as several others. */
const PAGE_COST = 200;
const costOf = (partition: string, source: string) =>
  partition === "work" || source === "forge-landed" ? 8 : 1;
/** No page holds more keys than this. */
const mostKeys = (partition: string) => PAGE_COST / costOf(partition, "");

/** How many neighbouring pages are kept as one, so that the last decision has
 * few to add up and a late fact few to count again. */
const FOLDED_PAGES = 32;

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
  readonly pages: number;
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
        WHERE o.p=${partition} AND COALESCE(o.occurred_ms,o.observed_ms)>=${after?.atMs ?? startMs}
          AND ${through ? sql`COALESCE(o.occurred_ms,o.observed_ms)<=${through.atMs} AND ${PLACE}<=${place(through)}` : sql`COALESCE(o.occurred_ms,o.observed_ms)<${startMs + DAY_MS}`}
          ${after ? sql`AND ${PLACE}>${place(after)}` : sql.empty()}
        ${countedOrder} LIMIT ${mostKeys(partition)}`,
    )
    .map(({ source, event_id, revision, at }) => ({
      source,
      eventId: event_id,
      revision: storedInteger(revision, "observation.revision", 1),
      atMs: storedInteger(at, "counted time"),
    }));
}

/** The first of these keys whose facts one decision may count. */
function affordable(partition: string, keys: readonly Position[]) {
  let cost = 0;
  const end = keys.findIndex(({ source }) => {
    cost += costOf(partition, source);
    return cost > PAGE_COST;
  });
  return end < 0 ? keys : keys.slice(0, end);
}

/** Keep a counted page, as one with the page right before it while that is
 * small. */
function keepPage(day: DayPages, page: CountedPage) {
  const before = day.counted.at(-1);
  if (
    !before?.through ||
    before.through !== page.after ||
    before.pages >= FOLDED_PAGES
  ) {
    day.counted.push(page);
    return;
  }
  day.counted[day.counted.length - 1] = {
    after: before.after,
    through: page.through,
    pages: before.pages + page.pages,
    totals: sumTotals([...before.totals.values(), ...page.totals.values()]),
  };
}

/** Count the first page of what is left. A read that fails leaves it there. */
function countPage(tx: Queries, partition: string, day: DayPages) {
  const [span] = day.left;
  if (!span) return;
  const { startMs, openings } = day;
  const found = keysIn(tx, partition, startMs, span);
  const keys = affordable(partition, found);
  const totals = factTotals(tx, partition, startMs, keys, openings);
  const isWhole =
    keys.length === found.length && found.length < mostKeys(partition);
  const last = isWhole ? undefined : keys.at(-1);
  day.left.shift();
  if (last) day.left.unshift({ after: last, through: span.through });
  keepPage(day, {
    after: span.after,
    through: last ?? span.through,
    pages: 1,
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
