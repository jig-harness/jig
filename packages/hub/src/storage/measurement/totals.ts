// Scope: the totals of one day or month, worked out from what is stored. A day
// is worked out from its evidence, and a month from the totals of its days.
import { type SQL, sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import {
  type BoundaryReader,
  boundaryKey,
  boundaryReader,
  union,
} from "./boundary.ts";
import { readCharges } from "./charge-row.ts";
import { purgeReader } from "./erased.ts";
import {
  countedAt,
  countedSql,
  type Evidence,
  type Measure,
  type MeasuredKind,
  newestSql,
  readEvidence,
} from "./model.ts";
import { addMonths, DAY_MS, dayOf } from "./periods.ts";
import {
  chargeSample,
  type LaunchMap,
  launchesFor,
  type Openings,
  openingsOf,
  relativesOf,
  type Sample,
  samplesOf,
} from "./samples.ts";
import {
  add,
  decodeStats,
  EMPTY,
  negated,
  ofValue,
  possible,
  type Stats,
} from "./stats.ts";

export interface Total {
  readonly kind: MeasuredKind;
  /** The canonical list of the repositories it tells something about. */
  readonly boundary: string;
  readonly measure: string;
  readonly dimensions: string;
  readonly stats: Stats;
  readonly withdrawnAtMs: number | null;
}

/** The kind and the version of its counting rule. Another rule is another
 * definition, so totals made by different rules never add up. */
export const definitionOf = (kind: MeasuredKind) => `${kind}/1`;

const PURGED = "purged";
const markOf = (measure: string) => canonicalJson({ measure });

/** Says that a purge took work which these repositories shared with another one,
 * so their figure of that measure is not whole in that period. It names neither
 * the purged repository nor a model, and a mark that a later purge takes leaves
 * its measure to the next one. */
export const purgeMark = (
  boundary: string,
  taken: Pick<Total, "measure" | "dimensions">,
): Total => ({
  kind: PURGED as MeasuredKind,
  boundary,
  measure: PURGED,
  dimensions: isPurgeMark(taken) ? taken.dimensions : markOf(taken.measure),
  stats: EMPTY,
  withdrawnAtMs: null,
});
export const isPurgeMark = ({ measure }: Pick<Total, "measure">) =>
  measure === PURGED;

/** Whether a total, or the mark in its place, is about this measure. A mark that
 * names none is about each of them. */
export const isAbout = (
  measure: Measure,
  total: Pick<Total, "measure" | "dimensions">,
) =>
  isPurgeMark(total)
    ? total.dimensions === markOf(measure) || total.dimensions === "{}"
    : total.measure === measure;

export const totalKey = ({
  boundary,
  measure,
  dimensions,
}: Pick<Total, "boundary" | "measure" | "dimensions">) =>
  canonicalJson([boundary, measure, dimensions]);

/** Give every group the number of facts its measure had within its boundary, so
 * that a share can be read from one group. */
function withDenominators(groups: Map<string, Total>): Map<string, Total> {
  const facts = new Map<string, number>();
  const whole = ({ boundary, measure }: Total) =>
    canonicalJson([boundary, measure]);
  for (const group of groups.values()) {
    const { count, missing } = group.stats;
    const key = whole(group);
    facts.set(key, (facts.get(key) ?? 0) + count + missing);
  }
  for (const [key, group] of groups)
    groups.set(key, {
      ...group,
      stats: { ...group.stats, denominator: facts.get(whole(group)) ?? 0 },
    });
  return groups;
}

/** Add up totals that have the same boundary, measure and dimensions. */
export function sumTotals(parts: Iterable<Total>): Map<string, Total> {
  const groups = new Map<string, Total>();
  for (const part of parts) {
    const key = totalKey(part);
    const held = groups.get(key);
    groups.set(
      key,
      held ? { ...held, stats: add(held.stats, part.stats) } : part,
    );
  }
  return withDenominators(groups);
}

const DAY = sql.raw("o.source NOT IN ('tracker','forge','ci')");

const within = (at: SQL, startMs: number, endMs: number) =>
  sql`${at}>=${startMs} AND ${at}<${endMs}`;

/** Which rows are read: a condition on the row `o`, and where it comes from. */
interface Place {
  readonly where: SQL;
  readonly from?: SQL;
}

/** A check is counted once, on the day a trusted read first saw it, with the
 * state it has now. Reading it again neither moves nor repeats it. */
function checksOf(tx: Queries, partition: string, { where, from }: Place) {
  const first = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='ci' AND ${where}
      AND substr(o.event_id,1,8)='trusted:'
      AND NOT EXISTS (SELECT 1 FROM observation AS e WHERE e.p=o.p AND e.source=o.source
        AND e.event_id=o.event_id AND e.revision<o.revision)
      AND NOT EXISTS (SELECT 1 FROM trimmed_evidence AS t WHERE t.p=o.p AND t.source=o.source
        AND t.event_id=o.event_id)`,
    from,
  );
  if (first.length === 0) return [];
  const checks = canonicalJson(first.map(({ eventId }) => eventId));
  return readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='ci' AND ${newestSql}
      AND o.event_id IN (SELECT value FROM json_each(${checks}))`,
  );
}

/** How the events of a run and of a claim begin. */
const EVENTS: Partial<Record<MeasuredKind, string>> = {
  run: '["result",',
  claim: '["charge",',
};

/** Leaves the rows of other kinds unread, where only runs or claims are asked
 * for: a day of work has as many receipts, and each kind is counted alone. */
function onlyEvents(kinds: ReadonlySet<MeasuredKind> | undefined) {
  const events = [...(kinds ?? [])].map((kind) => EVENTS[kind]);
  return events.length === 0 || events.includes(undefined)
    ? sql.empty()
    : sql`AND substr(o.event_id,1,10) IN (SELECT value FROM json_each(${JSON.stringify(events)}))`;
}

/** The evidence of one day or of a part of it. A day has far more checks than anything else, so
 * they are read only for a kind that needs them. */
function evidenceOf(
  tx: Queries,
  partition: string,
  place: Place,
  kinds?: ReadonlySet<MeasuredKind>,
) {
  const checks = kinds?.has("check") ?? true;
  const others = !kinds || [...kinds].some((kind) => kind !== "check");
  return [
    ...(others
      ? readEvidence(
          tx,
          sql`o.p=${partition} AND ${DAY} AND ${place.where} AND ${newestSql} ${onlyEvents(kinds)}`,
          place.from,
        )
      : []),
    ...(checks ? checksOf(tx, partition, place) : []),
  ];
}

export const mergesOf = (
  tx: Queries,
  partition: string,
  startMs: number,
  endMs = startMs + DAY_MS,
) =>
  readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='forge-landed' AND ${within(countedSql, startMs, endMs)} AND ${newestSql}`,
  );

/** The total that one sample makes. */
export const placed = (
  kind: MeasuredKind,
  boundary: string,
  { measure, dimensions, value }: Sample,
): Total => ({
  kind,
  boundary,
  measure,
  dimensions: canonicalJson(dimensions),
  stats: ofValue(value),
  withdrawnAtMs: null,
});

/** A purge ends the whole day it falls in. The total still says that there was
 * one, or a smaller one would look like everything. */
const ended = (total: Total, purgedMs: number): Total => ({
  ...total,
  stats: EMPTY,
  withdrawnAtMs: purgedMs,
});

/** What a fact adds to the day that starts then. The purges and the relatives
 * are read once for all the facts that one decision asks for. */
function evidenceTotals(
  tx: Queries,
  openings: Openings,
  opts: {
    boundaries?: ReturnType<typeof boundaryReader> | undefined;
    relatives?: ReturnType<typeof relativesOf> | undefined;
    measure?: Measure | undefined;
    launches?: LaunchMap | undefined;
  } = {},
) {
  const {
    boundaries = boundaryReader(tx),
    relatives = relativesOf(tx),
    measure,
    launches,
  } = opts;
  const purgeAt = purgeReader(tx);
  return (row: Evidence, startMs: number): Total[] => {
    const { kind } = row;
    if (kind === "report") return [];
    const rowOwn = boundaries.of(row);
    const list = samplesOf(tx, row, openings, relatives, measure, launches);
    return list.flatMap((sample) => {
      const own = sample.extraBoundary
        ? union([rowOwn, sample.extraBoundary])
        : rowOwn;
      const purge = purgeAt(own, startMs);
      const total = placed(kind, boundaryKey(own), sample);
      if (purge !== undefined) return [ended(total, purge)];
      if (!sample.countedIn) return [total];
      // It adds nothing here. The two together still withhold the total of one
      // from a reader who may not see the other.
      const both = union([own, boundaries.of(sample.countedIn)]);
      const boundary = boundaryKey(both);
      if (boundary === total.boundary) return [];
      // Nobody may see work of unknown repositories, so its total is a gap.
      const stats = both.length > 0 ? EMPTY : ofValue(null);
      return [{ ...total, boundary, stats }];
    });
  };
}

function fromCharges(
  tx: Queries,
  boundaries: BoundaryReader,
  kind: "charge" | "merged",
  startMs: number,
): Total[] {
  const at = sql.raw(kind === "charge" ? "occurred_ms" : "merge_ms");
  const purgeAt = purgeReader(tx);
  return readCharges(tx, within(at, startMs, startMs + DAY_MS)).flatMap(
    (charge) => {
      const boundary = boundaries.ofWork(charge);
      const purge = purgeAt(boundary, startMs);
      // A purged charge is gone from the day of its merge as well.
      if (!purge && purgeAt(boundary, charge.occurredAtMs)) return [];
      const total = placed(
        kind,
        boundaryKey(boundary),
        chargeSample(kind, charge),
      );
      return purge === undefined ? total : ended(total, purge);
    },
  );
}

/** The primary key of a stored fact within its partition. */
export interface FactKey {
  readonly source: string;
  readonly eventId: string;
  readonly revision: number;
}

/** What these facts alone add to the totals of their day. */
export function factTotals(
  tx: Queries,
  partition: string,
  startMs: number,
  keys: readonly FactKey[],
  openings: Openings,
): Map<string, Total> {
  const totalsOf = evidenceTotals(tx, openings);
  const named = keys.map(({ source, eventId, revision }) => [
    source,
    eventId,
    revision,
  ]);
  const rows = evidenceOf(tx, partition, {
    where: sql`1=1`,
    from: sql`json_each(${canonicalJson(named)}) AS k
      CROSS JOIN observation AS o INDEXED BY sqlite_autoindex_observation_1
      ON o.p=${partition} AND o.source=json_extract(k.value,'$[0]')
      AND o.event_id=json_extract(k.value,'$[1]') AND o.revision=json_extract(k.value,'$[2]')`,
  });
  return sumTotals(rows.flatMap((row) => totalsOf(row, startMs)));
}

/** What the confirmed charges add to the totals of a day. */
export function chargeTotals(
  tx: Queries,
  partition: string,
  startMs: number,
  boundaries = boundaryReader(tx),
): Total[] {
  if (partition !== "work") return [];
  return (["charge", "merged"] as const).flatMap((kind) =>
    fromCharges(tx, boundaries, kind, startMs),
  );
}

/** Every total of one day, from the evidence that is stored for it now. With
 * `kinds`, only the totals of these kinds are whole. */
export function dayTotals(
  tx: Queries,
  partition: string,
  startMs: number,
  kinds?: ReadonlySet<MeasuredKind>,
  relatives = relativesOf(tx),
  measure?: Measure,
): Map<string, Total> {
  const boundaries = boundaryReader(tx);
  const totalsOf = evidenceTotals(tx, openingsOf(tx), {
    boundaries,
    relatives,
    measure,
  });
  const rows = evidenceOf(
    tx,
    partition,
    { where: within(countedSql, startMs, startMs + DAY_MS) },
    kinds,
    // The others would ask for their relatives one by one, for nothing.
  ).filter(({ kind }) => kind !== "report" && (kinds?.has(kind) ?? true));
  relatives.readAhead(rows.filter(({ kind }) => kind === "claim"));
  const charges =
    measure === "attempt-duration-ms"
      ? []
      : chargeTotals(tx, partition, startMs, boundaries);
  return sumTotals([
    ...rows.flatMap((row) => totalsOf(row, startMs)),
    ...charges,
  ]);
}

/** The kinds whose facts add the same to a day whatever else is stored. */
const ALONE: ReadonlySet<MeasuredKind> = new Set([
  "check",
  "review",
  "finding",
  "thread",
]);

/** What one change took from a day and added to it. */
export interface Move {
  readonly removes?: Evidence | undefined;
  readonly adds?: Evidence | undefined;
}

/** The totals of a stored day after some of its facts changed, from the stored
 * totals and those facts alone. Undefined when the stored totals cannot say,
 * and the day has to be worked out from its evidence. */
export function movedTotals(
  tx: Queries,
  partition: string,
  startMs: number,
  kinds: ReadonlySet<MeasuredKind>,
  moves: readonly Move[],
): ReadonlyMap<string, Total> | undefined {
  if (![...kinds].every((kind) => ALONE.has(kind))) return undefined;
  const held = storedTotals(
    tx,
    partition,
    sql`resolution='day' AND start_ms=${startMs}`,
  ).filter(({ kind }) => kinds.has(kind));
  const totalsOf = evidenceTotals(tx, openingsOf(tx));
  const of = (row: Evidence | undefined) => (row ? totalsOf(row, startMs) : []);
  const parts = [
    ...held,
    ...moves.flatMap(({ adds }) => of(adds)),
    ...moves.flatMap(({ removes }) =>
      of(removes).map((total) => ({ ...total, stats: negated(total.stats) })),
    ),
  ];
  if (parts.some(({ withdrawnAtMs }) => withdrawnAtMs !== null))
    return undefined;
  const totals = sumTotals(parts);
  for (const [key, { stats }] of totals) {
    if (!possible(stats)) return undefined;
    if (stats.count + stats.missing === 0) totals.delete(key);
  }
  return totals;
}

/** Those of a day's merges alone, which leaves its many checks unread. */
export function mergeTotals(
  tx: Queries,
  partition: string,
  startMs: number,
  openings?: Openings,
  merges: readonly Evidence[] = mergesOf(tx, partition, startMs),
  measure?: Measure,
): Map<string, Total> {
  const open = measure === "merges" ? () => [] : (openings ?? openingsOf(tx));
  const launches =
    measure === "merges" ? undefined : launchesFor(tx, merges, open);
  const totalsOf = evidenceTotals(tx, open, { measure, launches });
  return sumTotals(merges.flatMap((row) => totalsOf(row, startMs)));
}

/** The cycle time of each merge in a period, not added up. Each has the boundary
 * and the purge that it brings to the total of its day. */
export function mergeCycles(
  tx: Queries,
  partition: string,
  startMs: number,
  endMs: number,
  openings: Openings,
  merges: readonly Evidence[] = mergesOf(tx, partition, startMs, endMs),
): Total[] {
  const launches = launchesFor(tx, merges, openings);
  const totalsOf = evidenceTotals(tx, openings, { launches });
  return merges
    .flatMap((row) => totalsOf(row, dayOf(countedAt(row))))
    .filter(({ measure }) => measure === "cycle-time-ms");
}

/** Published totals that match a condition on the table `period_summary`. */
export function storedTotals(
  tx: Queries,
  partition: string,
  where: SQL,
): Total[] {
  return tx
    .all<{
      binding: string;
      measure: string;
      definition: string;
      dimensions: string;
      stats: string;
      withdrawn_ms: bigint | null;
    }>(
      sql`SELECT binding,measure,definition,dimensions,stats,withdrawn_ms FROM period_summary
        WHERE p=${partition} AND ${where}`,
    )
    .map((row) => ({
      kind: row.definition.split("/")[0] as MeasuredKind,
      boundary: row.binding,
      measure: row.measure,
      dimensions: row.dimensions,
      stats: decodeStats(row.stats),
      withdrawnAtMs:
        row.withdrawn_ms === null ? null : Number(row.withdrawn_ms),
    }));
}

/** Which totals of a period were taken back, and when. A day takes the month
 * with it for every total of the same kind and boundary. */
export interface Withdrawals {
  get(total: Pick<Total, "kind" | "boundary">): number | undefined;
}

/** The totals of a month, from the totals of its days. */
export function monthTotals(days: readonly Total[]): {
  readonly totals: Map<string, Total>;
  readonly withdrawn: Withdrawals;
} {
  const key = ({ kind, boundary }: Pick<Total, "kind" | "boundary">) =>
    canonicalJson([kind, boundary]);
  const taken = new Map<string, number>();
  for (const day of days)
    if (day.withdrawnAtMs !== null)
      taken.set(
        key(day),
        Math.max(day.withdrawnAtMs, taken.get(key(day)) ?? 0),
      );
  return {
    totals: sumTotals(days.map((day) => ({ ...day, withdrawnAtMs: null }))),
    withdrawn: { get: (total) => taken.get(key(total)) },
  };
}

export const storedDays = (tx: Queries, partition: string, monthMs: number) =>
  storedTotals(
    tx,
    partition,
    sql`resolution='day' AND start_ms>=${monthMs} AND start_ms<${addMonths(monthMs, 1)}`,
  );
