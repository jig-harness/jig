// Scope: reading measurements under a reader's current grant. Scope is settled
// before anything is counted. A total that also rests on work the reader may
// not see is withheld, since a smaller number would look like the whole.
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  safeInteger,
  storedIdentifier,
  storedInteger,
} from "../connection.ts";
import { parseStoredJson } from "../records.ts";
import {
  boundaryOf,
  boundaryReader,
  maySee,
  type MeasurementReader,
  ofRepository,
  repositoryPartitions,
  type Sight,
  sightOf,
  TOTALS_CAPABILITIES,
} from "./boundary.ts";
import { isPurged, purgeOf } from "./erased.ts";
import { type MeasuredRow, measuredRow } from "./measured-row.ts";
import {
  countedAt,
  countedOrder,
  countedSql,
  type Evidence,
  MEASURES,
  type Measure,
  type MeasuredKind,
  newestSql,
  readEvidence,
} from "./model.ts";
import {
  addMonths,
  DAY_MS,
  dayOf,
  horizons,
  monthOf,
  type Resolution,
} from "./periods.ts";
import { progressOf } from "./publish.ts";
import type { Openings } from "./samples.ts";
import { add, EMPTY, exact, type Stats } from "./stats.ts";
import {
  dayTotals,
  isAbout,
  isPurgeMark,
  mergeTotals,
  monthTotals,
  storedTotals,
  type Total,
  totalKey,
} from "./totals.ts";

/** A figure, or why there is none. A measured zero, a fact that nobody stated
 * and a total that was taken back are never the same answer. */
export type MeasuredValue =
  | ({ readonly kind: "measured" } & Stats)
  | { readonly kind: "absent"; readonly missing: number }
  | { readonly kind: "withdrawn"; readonly atMs: number }
  | { readonly kind: "withheld" };

export interface MeasuredGroup {
  readonly dimensions: Readonly<Record<string, string>>;
  readonly value: MeasuredValue;
}

export interface PeriodQuery {
  readonly resolution: Resolution;
  /** The first millisecond of the UTC day or month. */
  readonly startMs: number;
  readonly measure: Measure;
}

interface PeriodAnswer {
  readonly ok: true;
  /** The repositories that these figures are about. */
  readonly covers: readonly string[];
  /** Totals of periods before this one are no longer kept. */
  readonly keptFromMs: number;
  readonly groups: readonly MeasuredGroup[];
}

const REPOSITORY_KINDS: readonly MeasuredKind[] = [
  "review",
  "merge",
  "check",
  "finding",
  "thread",
];

/** The partitions that hold the evidence of one kind. */
export function partitionsOf(tx: Queries, kind: MeasuredKind): string[] {
  const source = REPOSITORY_KINDS.includes(kind) ? "repo" : "work";
  return tx
    .all<{ p: string }>(
      sql`SELECT p FROM partition_head WHERE kind=${kind === "delivery" ? "tracker" : source} ORDER BY p`,
    )
    .map(({ p }) => storedIdentifier(p));
}

/** A day that is not stored yet holds no stored total, except for those that a
 * purge has withdrawn already. */
function ofDay(
  tx: Queries,
  partition: string,
  startMs: number,
  kind: MeasuredKind,
  measure?: Measure,
  openings?: Openings,
): Total[] {
  const stored = storedTotals(
    tx,
    partition,
    sql`resolution='day' AND start_ms=${startMs}`,
  );
  if (startMs < progressOf(tx, partition).dayMs) return stored;
  const live =
    kind === "merge"
      ? mergeTotals(tx, partition, startMs, openings, undefined, measure)
      : dayTotals(
          tx,
          partition,
          startMs,
          measure === "attempt-duration-ms" ? new Set(["run"]) : undefined,
          undefined,
          measure,
        );
  for (const total of stored) live.set(totalKey(total), total);
  return [...live.values()];
}

/** A month that is not over yet is the sum of the days it has had. */
function ofMonth(
  tx: Queries,
  partition: string,
  startMs: number,
  nowMs: number,
  kind: MeasuredKind,
): Total[] {
  if (startMs < progressOf(tx, partition).monthMs)
    return storedTotals(
      tx,
      partition,
      sql`resolution='month' AND start_ms=${startMs}`,
    );
  const endMs = Math.min(addMonths(startMs, 1), dayOf(nowMs) + DAY_MS);
  const days: Total[] = [];
  for (let day = startMs; day < endMs; day += DAY_MS)
    days.push(...ofDay(tx, partition, day, kind));
  const { totals, withdrawn } = monthTotals(days);
  return [...totals.values()].map((total) => ({
    ...total,
    withdrawnAtMs: withdrawn.get(total) ?? null,
  }));
}

const NEEDS_A_BILL: readonly Measure[] = ["confirmed-spend", "merged-spend"];
/** Nobody is told an amount of money that is known to be incomplete. */
const NEEDS_EVERY_FACT: readonly Measure[] = [
  "reported-spend",
  ...NEEDS_A_BILL,
];

const WITHHELD: MeasuredValue = { kind: "withheld" };

function figureOf(measure: Measure, parts: readonly Total[]): MeasuredValue {
  const atMs = parts.flatMap(({ withdrawnAtMs }) => withdrawnAtMs ?? []);
  if (atMs.length > 0) return { kind: "withdrawn", atMs: Math.max(...atMs) };
  const stats = parts.reduce((total, part) => add(total, part.stats), EMPTY);
  if (
    !exact(stats) ||
    (stats.missing > 0 && NEEDS_EVERY_FACT.includes(measure))
  )
    return WITHHELD;
  return stats.count === 0
    ? { kind: "absent", missing: stats.missing }
    : { kind: "measured", ...stats };
}

/** Without a bill nobody can say that nothing was spent, and a period the Hub no
 * longer keeps says nothing at all. Otherwise only the fact is missing. */
const nothingStored = (measure: Measure, isKept: boolean): MeasuredValue =>
  !isKept || NEEDS_A_BILL.includes(measure)
    ? WITHHELD
    : { kind: "absent", missing: 0 };

/** Groups in the order of their dimensions, the one without any first. */
const byDimensions = ([a]: [string, unknown], [b]: [string, unknown]) =>
  a.slice(1, -1) < b.slice(1, -1) ? -1 : 1;

/** Put the totals of one measure together for a reader. Dimensions that only
 * appear in work the reader may not see are not named. */
function shownTo(
  sight: Sight,
  measure: Measure,
  totals: readonly Total[],
): MeasuredGroup[] {
  const seen = totals.map((total) => ({
    total,
    sight: sight.of(boundaryOf(total.boundary)),
  }));
  const named = Map.groupBy(
    seen.filter((part) => part.sight !== "hidden"),
    ({ total }) => total.dimensions,
  );
  const shown: MeasuredGroup[] = [];
  let unnamed = false;
  for (const [dimensions, parts] of [...named].sort(byDimensions)) {
    const visible = parts.filter((part) => part.sight === "visible");
    if (visible.length === 0) unnamed = true;
    else
      shown.push({
        dimensions: parseStoredJson(dimensions) as MeasuredGroup["dimensions"],
        value:
          visible.length === parts.length
            ? figureOf(
                measure,
                visible.map(({ total }) => total),
              )
            : WITHHELD,
      });
  }
  if (!unnamed || sight.covers.length === 0) return shown;
  const others = shown.filter(
    ({ dimensions }) => Object.keys(dimensions).length > 0,
  );
  return [{ dimensions: {}, value: WITHHELD }, ...others];
}

/** Why no figure of this measure is whole in a period for the reader, if so.
 * Nothing says any more in which periods a purged repository had a part. So a
 * purge of one that the reader sees takes them all back, and a mark on shared
 * work withholds them. Until upkeep has made that mark, the purged total itself
 * says it. */
function notWhole(
  tx: Queries,
  sight: Sight,
  measure: Measure,
  totals: readonly Total[],
  startMs: number,
): MeasuredValue | undefined {
  const atMs = purgeOf(tx, sight.visible.names, startMs);
  if (atMs !== undefined) return { kind: "withdrawn", atMs };
  return totals.some((total) => {
    if (!isAbout(measure, total)) return false;
    const boundary = boundaryOf(total.boundary);
    const seen = sight.of(boundary);
    return isPurgeMark(total)
      ? seen === "visible" || seen === "mixed"
      : seen === "mixed" && isPurged(tx, boundary, startMs);
  })
    ? WITHHELD
    : undefined;
}

/** The groups with this in place of their figures. */
const instead = (
  value: MeasuredValue,
  groups: readonly MeasuredGroup[],
): readonly MeasuredGroup[] =>
  groups.length > 0
    ? groups.map((group) =>
        group.value.kind === "withheld" ? group : { ...group, value },
      )
    : [{ dimensions: {}, value }];

/** A stored total stays when its last fact has moved to another group. One that
 * also rests on hidden work is not called empty, as it may stand for a fact that
 * is counted there. */
const saysSomething = (sight: Sight, total: Total) =>
  total.withdrawnAtMs !== null ||
  total.stats.count + total.stats.missing > 0 ||
  sight.of(boundaryOf(total.boundary)) === "mixed";

/** What a reader may see in totals. Those can outlive their evidence, and a bare
 * ID shared with an unauthorized partition cannot tell which forge contributed,
 * so such an ID counts as resting on hidden work. */
export function totalsSightOf(tx: Queries, sight: Sight) {
  const ambiguous = new Set(
    repositoryPartitions(tx)
      .filter((partition) => !sight.seesPartition(partition))
      .flatMap(ofRepository)
      .filter((id) => sight.of([id]) === "visible"),
  );
  const totalSight: Sight = {
    ...sight,
    of: (boundary) =>
      boundary.some((id) => ambiguous.has(id)) ? "mixed" : sight.of(boundary),
  };
  return { ambiguous, totalSight };
}

/** The totals of one measure in one day or month. */
export function readTotals(
  tx: Queries,
  reader: MeasurementReader,
  { resolution, startMs, measure }: PeriodQuery,
  nowMs: number,
  openings?: Openings,
) {
  const sight = sightOf(tx, reader, nowMs, TOTALS_CAPABILITIES);
  if ("ok" in sight) return sight;
  const isDay = resolution === "day";
  if (startMs !== (isDay ? dayOf(startMs) : monthOf(startMs)))
    throw new HubStorageError(
      "invalid-input",
      "expected the start of a period",
    );
  const { dailyMs, monthlyMs } = horizons(nowMs);
  const keptFromMs = isDay ? dailyMs : monthlyMs;
  const kind = MEASURES[measure];
  const { ambiguous, totalSight } = totalsSightOf(tx, sight);
  const all = partitionsOf(tx, kind).flatMap((partition) => {
    const hidden =
      partition.startsWith("repo:") && !sight.seesPartition(partition);
    if (hidden && ofRepository(partition).some((id) => ambiguous.has(id)))
      return [];
    const values = isDay
      ? ofDay(tx, partition, startMs, kind, measure, openings)
      : ofMonth(tx, partition, startMs, nowMs, kind);
    // A mixed total can withhold an incomplete answer for an authorized
    // repository, and so can a mark, which names only what a purge has left. A
    // hidden partition can never contribute a measured total.
    return hidden
      ? values.filter(
          (total) =>
            isPurgeMark(total) ||
            sight.of(boundaryOf(total.boundary)) === "mixed",
        )
      : values;
  });
  // A purge counts at once, also while the rows it covers are still here.
  const totals = all.filter(
    (total) =>
      total.measure === measure &&
      saysSomething(totalSight, total) &&
      !isPurged(tx, boundaryOf(total.boundary), startMs),
  );
  const why = notWhole(tx, totalSight, measure, all, startMs);
  const shown = shownTo(totalSight, measure, totals);
  const nothing = nothingStored(measure, startMs >= keptFromMs);
  const groups =
    shown.length > 0 ? shown : [{ dimensions: {}, value: nothing }];
  const answer: PeriodAnswer = {
    ok: true,
    covers: sight.covers,
    keptFromMs,
    groups: why ? instead(why, shown) : groups,
  };
  return answer;
}

/** When this Hub first learned of a merge in the reader's repositories. The day
 * it did, and any day before, may hold merges that it never read. */
export function readFirstMerge(
  tx: Queries,
  reader: MeasurementReader,
  nowMs: number,
) {
  const sight = sightOf(tx, reader, nowMs, TOTALS_CAPABILITIES);
  if ("ok" in sight) return sight;
  const boundaries = boundaryReader(tx);
  const seen = partitionsOf(tx, "merge").flatMap((partition) => {
    if (partition.startsWith("repo:") && !sight.seesPartition(partition))
      return [];
    const own = boundaries.of({
      partition,
      binding: "",
      workId: null,
      details: {},
    });
    if (sight.of(own) !== "visible") return [];
    // Evidence is trimmed after a while, and what is left of it still counts.
    const row = first<{ at: bigint | null }>(
      tx,
      sql`SELECT min(at) AS at FROM (
        SELECT min(observed_ms) AS at FROM observation WHERE p=${partition} AND source='forge-landed'
        UNION ALL SELECT min(counted_ms) FROM trimmed_evidence WHERE p=${partition} AND kind='merge')`,
    );
    return row?.at == null ? [] : [storedInteger(row.at, "first merge")];
  });
  return {
    ok: true,
    atMs: seen.length > 0 ? Math.min(...seen) : null,
  } as const;
}

export interface EvidencePosition {
  readonly atMs: number;
  readonly source: string;
  readonly eventId: string;
  readonly revision: number;
}

export interface EvidenceQuery {
  readonly partition: string;
  readonly fromMs: number;
  readonly toMs: number;
  readonly limit: number;
  readonly after?: EvidencePosition;
}

const PAGE = 200;

function nextEvidence(
  tx: Queries,
  { partition, fromMs, toMs }: EvidenceQuery,
  after: EvidencePosition | undefined,
) {
  const rest = after
    ? sql`AND (${countedSql},o.source,o.event_id,o.revision)>(${after.atMs},${after.source},${after.eventId},${after.revision})`
    : sql``;
  return readEvidence(
    tx,
    sql`o.p=${partition} AND ${countedSql}>=${fromMs} AND ${countedSql}<${toMs} AND ${newestSql} ${rest}
      ${countedOrder} LIMIT ${PAGE}`,
  );
}

const positionOf = (row: Evidence): EvidencePosition => ({
  atMs: countedAt(row),
  source: row.source,
  eventId: row.eventId,
  revision: row.revision,
});

/** The measured facts of one partition in a period. Facts about work that the
 * reader may not see are left out without a trace. */
export function readRows(
  tx: Queries,
  reader: MeasurementReader,
  query: EvidenceQuery,
  nowMs: number,
) {
  const sight = sightOf(tx, reader, nowMs);
  if ("ok" in sight) return sight;
  safeInteger(query.limit, "row limit", 1);
  const boundaries = boundaryReader(tx);
  const mayShow = (row: Evidence) =>
    maySee(sight, boundaries, row) &&
    !isPurged(tx, boundaries.of(row), countedAt(row));
  const rows: MeasuredRow[] = [];
  let after = query.after;
  for (;;) {
    const page = nextEvidence(tx, query, after);
    for (const row of page) {
      if (!mayShow(row)) continue;
      if (rows.length === query.limit)
        return { ok: true, rows, more: true } as const;
      rows.push(measuredRow(tx, row, sight, boundaries));
    }
    const last = page.at(-1);
    if (!last || page.length < PAGE)
      return { ok: true, rows, more: false } as const;
    after = positionOf(last);
  }
}
