// Scope: storing the totals of finished days and months, and keeping them true.
// Late evidence changes a stored total in the decision that records it. Once
// the evidence of that day is gone the total cannot be worked out again, so it
// is withdrawn, and so is the month that it is part of.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import {
  type BoundaryReader,
  boundaryKey,
  boundaryOf,
  UNKNOWN_KEY,
} from "./boundary.ts";
import { dayInPages, forgetDay, reopenDay } from "./day-pages.ts";
import { isPurged, namesLeft } from "./erased.ts";
import {
  countedAt,
  countedSql,
  type Evidence,
  type MeasuredKind,
} from "./model.ts";
import {
  addMonths,
  DAY_MS,
  dayOf,
  horizons,
  monthOf,
  type Resolution,
} from "./periods.ts";
import { relativesOf } from "./samples.ts";
import { EMPTY, encodeStats, exact, type Stats } from "./stats.ts";
import {
  dayTotals,
  definitionOf,
  monthTotals,
  type Move,
  movedTotals,
  purgeMark,
  storedDays,
  storedTotals,
  type Total,
  totalKey,
} from "./totals.ts";

export interface Period {
  readonly partition: string;
  readonly resolution: Resolution;
  readonly startMs: number;
}

export interface Progress {
  /** Every day before this one is stored. */
  readonly dayMs: number;
  readonly monthMs: number;
}

export function progressOf(tx: Queries, partition: string): Progress {
  const row = first<{ day_ms: bigint; month_ms: bigint }>(
    tx,
    sql`SELECT day_ms,month_ms FROM measurement_progress WHERE p=${partition}`,
  );
  return {
    dayMs: storedInteger(row?.day_ms ?? 0, "measurement_progress.day_ms"),
    monthMs: storedInteger(row?.month_ms ?? 0, "measurement_progress.month_ms"),
  };
}

function saveProgress(
  tx: Queries,
  partition: string,
  { dayMs, monthMs }: Progress,
) {
  tx.run(sql`INSERT INTO measurement_progress(p,day_ms,month_ms)
    VALUES (${partition},${dayMs},${monthMs})
    ON CONFLICT(p) DO UPDATE SET day_ms=excluded.day_ms,month_ms=excluded.month_ms`);
}

/** A place where evidence was added, or now counts as something else. */
export interface Change {
  readonly atMs: number;
  /** The canonical list of the repositories it tells something about. */
  readonly boundary: string;
  /** The fact as it counted before and as it counts now, where both are known.
   * Without it the whole day is worked out again. */
  readonly move?: Move;
}

export const changeOf = (
  boundaries: BoundaryReader,
  row: Pick<
    Evidence,
    | "partition"
    | "binding"
    | "workId"
    | "details"
    | "occurredAtMs"
    | "observedAtMs"
  >,
): Change => ({
  atMs: countedAt(row),
  boundary: boundaryKey(boundaries.of(row)),
});

/** The stored totals that a change can concern. */
interface Concern {
  readonly kinds: ReadonlySet<MeasuredKind>;
  readonly boundaries: ReadonlySet<string>;
}

/** Whether a total can be worked out, and what becomes of one that cannot: it
 * is withdrawn if something behind it changed, and stands as it is if not. One
 * that a purge covers is not stored at all. */
type Standing = "known" | "withdrawn" | "unchanged" | "purged";

const unknown = (boundary: string, concern: Concern | undefined): Standing =>
  concern?.boundaries.has(boundary) === false ? "unchanged" : "withdrawn";

/** Store one total. Without figures it is withdrawn and keeps none. */
export function store(
  tx: Queries,
  { partition, resolution, startMs }: Period,
  { boundary, measure, kind, dimensions }: Total,
  stats: Stats | undefined,
  nowMs: number,
) {
  const known = stats !== undefined && exact(stats);
  tx.run(sql`INSERT INTO period_summary(p,binding,resolution,start_ms,measure,definition,dimensions,revision,stats,withdrawn_ms)
    VALUES (${partition},${boundary},${resolution},${startMs},${measure},${definitionOf(kind)},${dimensions},1,
      ${encodeStats(known ? stats : EMPTY)},${known ? null : nowMs})
    ON CONFLICT(p,binding,resolution,start_ms,measure,definition,dimensions) DO UPDATE SET
      revision=period_summary.revision+1,stats=excluded.stats,withdrawn_ms=excluded.withdrawn_ms
    WHERE period_summary.withdrawn_ms IS NULL
      AND (period_summary.stats<>excluded.stats OR excluded.withdrawn_ms IS NOT NULL)`);
}

/** Store nothing of a total that a purge covers: the purge alone says that the
 * period is not whole for that repository. Those that shared the work get a mark
 * instead, since no purge names them. */
export function endPurged(
  tx: Queries,
  period: Period,
  total: Pick<Total, "boundary" | "measure" | "dimensions">,
  nowMs: number,
) {
  const left = namesLeft(tx, boundaryOf(total.boundary), period.startMs);
  if (left.length > 0)
    store(tx, period, purgeMark(boundaryKey(left), total), undefined, nowMs);
}

/** Bring the stored totals of a period in line with what it holds now. A total
 * that was withdrawn stays withdrawn. */
function reconcile(
  tx: Queries,
  period: Period,
  now: ReadonlyMap<string, Total>,
  standingOf: (total: Total, before: Stats) => Standing,
  nowMs: number,
  concern: Concern | undefined,
) {
  const { partition, resolution, startMs } = period;
  const concerned = ({ kind }: Total) => concern?.kinds.has(kind) ?? true;
  const held = storedTotals(
    tx,
    partition,
    sql`resolution=${resolution} AND start_ms=${startMs}`,
  );
  const before = new Map(held.map((total) => [totalKey(total), total.stats]));
  const groups = new Map(
    [...held.map((total) => ({ ...total, stats: EMPTY })), ...now.values()]
      .filter(concerned)
      .map((total) => [totalKey(total), total]),
  );
  for (const total of groups.values()) {
    const standing = standingOf(total, before.get(totalKey(total)) ?? EMPTY);
    if (standing === "unchanged") continue;
    if (standing === "purged") {
      endPurged(tx, period, total, nowMs);
      continue;
    }
    const stats = standing === "known" ? total.stats : undefined;
    store(tx, period, total, stats, nowMs);
  }
}

/** Whether less is known than when the total was stored. */
const shrinks = (before: Stats, now: Stats) =>
  now.total < before.total ||
  now.count < before.count ||
  now.count + now.missing < before.count + before.missing;

/** The boundaries of a day whose evidence is at least partly trimmed. */
export function trimmedOf(tx: Queries, partition: string, startMs: number) {
  return new Set(
    tx
      .all<{ kind: string; boundary: string }>(
        sql`SELECT DISTINCT kind,boundary FROM trimmed_evidence
          WHERE p=${partition} AND counted_ms>=${startMs} AND counted_ms<${startMs + DAY_MS}`,
      )
      .map(({ kind, boundary }) => canonicalJson([kind, boundary])),
  );
}

function settleDay(
  tx: Queries,
  partition: string,
  startMs: number,
  nowMs: number,
  concern?: Concern,
  totals: ReadonlyMap<string, Total> = dayTotals(
    tx,
    partition,
    startMs,
    concern?.kinds,
  ),
) {
  const trimmed = trimmedOf(tx, partition, startMs);
  const isOld = startMs < horizons(nowMs).evidenceMs;
  reconcile(
    tx,
    { partition, resolution: "day", startMs },
    totals,
    ({ kind, boundary, stats }, before) => {
      if (isPurged(tx, boundaryOf(boundary), startMs)) return "purged";
      // Evidence of an old day may be gone, so fewer figures are not trusted.
      // But the history of an issue leaves the unknown ones once it is bound.
      const mayLeave = kind === "delivery" && boundary === UNKNOWN_KEY;
      const isSuspect = isOld && !mayLeave && shrinks(before, stats);
      return trimmed.has(canonicalJson([kind, boundary])) || isSuspect
        ? unknown(boundary, concern)
        : "known";
    },
    nowMs,
    concern,
  );
}

/** Late work proof changes only merge figures. The merge rows have already
 * been counted, so reconciling them need not read checks or other evidence. */
export function settleMergeDay(
  tx: Queries,
  partition: string,
  day: number,
  nowMs: number,
  totals: ReadonlyMap<string, Total>,
  boundaries: readonly string[],
) {
  const concern: Concern = {
    kinds: new Set(["merge"]),
    boundaries: new Set(boundaries),
  };
  settleDay(tx, partition, day, nowMs, concern, totals);
  const month = monthOf(day);
  if (month < progressOf(tx, partition).monthMs)
    settleMonth(tx, partition, month, nowMs, concern);
}

export function settleMonth(
  tx: Queries,
  partition: string,
  startMs: number,
  nowMs: number,
  concern?: Concern,
) {
  const { totals, withdrawn } = monthTotals(storedDays(tx, partition, startMs));
  const whole = startMs >= horizons(nowMs).dailyMs;
  reconcile(
    tx,
    { partition, resolution: "month", startMs },
    totals,
    (total) => {
      if (isPurged(tx, boundaryOf(total.boundary), startMs)) return "purged";
      if (withdrawn.get(total) !== undefined) return "withdrawn";
      return whole ? "known" : unknown(total.boundary, concern);
    },
    nowMs,
    concern,
  );
}

/** The totals of a stored day after these changes, without reading its other
 * facts. An old day may have lost some, which only reading them shows. */
function totalsAfter(
  tx: Queries,
  partition: string,
  day: number,
  kinds: ReadonlySet<MeasuredKind>,
  changes: readonly Change[],
  nowMs: number,
) {
  if (day < horizons(nowMs).evidenceMs) return undefined;
  const moves = changes.flatMap(({ move }) => (move ? [move] : []));
  return moves.length === changes.length
    ? movedTotals(tx, partition, day, kinds, moves)
    : undefined;
}

/** Evidence of these kinds changed in these places. Bring every stored period it
 * is counted in up to date. A day that is not stored yet only counts them when it
 * is, so a day that is being counted reads these places again. */
export function evidenceChanged(
  tx: Queries,
  partition: string,
  kinds: readonly MeasuredKind[],
  changes: readonly Change[],
  nowMs: number,
) {
  const { dayMs, monthMs } = progressOf(tx, partition);
  const { dailyMs } = horizons(nowMs);
  // Another claim of the same charge can stand from now on, and no change names it.
  const movesOthers = kinds.includes("claim");
  for (const { atMs } of changes) reopenDay(tx, partition, atMs, movesOthers);
  const days = Map.groupBy(changes, ({ atMs }) => dayOf(atMs));
  const months = new Map<number, Concern>();
  const concerned = new Set(kinds);
  // Settling writes totals and no evidence, so all the days can share it.
  const relatives = relativesOf(tx);
  for (const [day, changed] of days) {
    if (day >= dayMs || day < dailyMs) continue;
    const boundaries = new Set(changed.map(({ boundary }) => boundary));
    settleDay(
      tx,
      partition,
      day,
      nowMs,
      { kinds: concerned, boundaries },
      totalsAfter(tx, partition, day, concerned, changed, nowMs) ??
        dayTotals(tx, partition, day, concerned, relatives),
    );
    const month = monthOf(day);
    const held = months.get(month)?.boundaries ?? [];
    months.set(month, {
      kinds: concerned,
      boundaries: new Set([...held, ...boundaries]),
    });
  }
  for (const [month, concern] of months)
    if (month < monthMs) settleMonth(tx, partition, month, nowMs, concern);
}

/** The first time at or after `fromMs` that something is counted at. */
export function nextCounted(
  tx: Queries,
  partition: string,
  fromMs: number,
): number | undefined {
  const charged = (column: string) =>
    sql`SELECT min(${sql.raw(column)}) FROM charge WHERE p=${partition} AND ${sql.raw(column)}>=${fromMs}`;
  const row = first<{ at: bigint | null }>(
    tx,
    sql`SELECT min(at) AS at FROM (
      SELECT min(${countedSql}) AS at FROM observation AS o WHERE o.p=${partition} AND ${countedSql}>=${fromMs}
      UNION ALL ${charged("occurred_ms")} UNION ALL ${charged("merge_ms")})`,
  );
  return row?.at == null ? undefined : storedInteger(row.at, "counted time");
}

/** Store the totals of the next finished day. Days without evidence are passed
 * over, and an empty day stays without totals. A decision counts one page of
 * the day and answers true while pages are left. The last one stores all totals
 * together with the progress, so no reader and no restart sees half a day. */
export function publishNextDay(
  tx: Queries,
  partition: string,
  nowMs: number,
): boolean {
  const through = progressOf(tx, partition);
  const today = dayOf(nowMs);
  if (through.dayMs >= today) {
    forgetDay(tx, partition);
    return false;
  }
  const from = Math.max(through.dayMs, horizons(nowMs).dailyMs);
  // Asked before every page: evidence can still arrive for an earlier day.
  const day = Math.min(dayOf(nextCounted(tx, partition, from) ?? today), today);
  if (day < today) {
    const totals = dayInPages(tx, partition, day);
    if (!totals) return true;
    settleDay(tx, partition, day, nowMs, undefined, totals);
  }
  saveProgress(tx, partition, {
    ...through,
    dayMs: Math.min(day + DAY_MS, today),
  });
  return false;
}

/** Store the totals of the next month whose days are all stored. */
export function publishNextMonth(
  tx: Queries,
  partition: string,
  nowMs: number,
) {
  const through = progressOf(tx, partition);
  const open = monthOf(through.dayMs);
  if (through.monthMs >= open) return;
  const row = first<{ start_ms: bigint | null }>(
    tx,
    sql`SELECT min(start_ms) AS start_ms FROM period_summary
      WHERE p=${partition} AND resolution='day' AND start_ms>=${through.monthMs}`,
  );
  const next =
    row?.start_ms == null ? open : storedInteger(row.start_ms, "day");
  const month = Math.min(monthOf(next), open);
  if (month < open) settleMonth(tx, partition, month, nowMs);
  saveProgress(tx, partition, {
    ...through,
    monthMs: month < open ? addMonths(month, 1) : open,
  });
}
