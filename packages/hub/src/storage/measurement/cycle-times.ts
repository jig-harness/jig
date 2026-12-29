// Scope: how long merged pull requests took, for each day of a window and as one
// median over the whole window. The median comes from the merges themselves,
// since the figures of days cannot give it. It is never told where the total of
// a day is not: a median of fewer merges would look like that of all of them.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "../connection.ts";
import { openedByIndex, openedPullsInRange } from "../publication.ts";
import type { RowWrite } from "../row-changes.ts";
import { completeWorkRead } from "../work-read-rows.ts";
import {
  boundaryOf,
  type MeasurementReader,
  sightOf,
  TOTALS_CAPABILITIES,
} from "./boundary.ts";
import { changedOpeningWork } from "./cycle-upkeep.ts";
import { DAY_MS } from "./periods.ts";
import {
  type MeasuredGroup,
  type MeasuredValue,
  partitionsOf,
  readFirstMerge,
  readTotals,
  totalsSightOf,
} from "./reads.ts";
import { type Openings, openingsOf } from "./samples.ts";
import { medianOf } from "./stats.ts";
import { mergeCycles, mergesOf, type Total } from "./totals.ts";

/** The median over the merges that stated a time, or why there is none. */
export type MedianValue =
  | {
      readonly kind: "measured";
      readonly medianMs: number;
      readonly count: number;
      readonly missing: number;
    }
  | Exclude<MeasuredValue, { readonly kind: "measured" }>;

/** Why nothing may be said of a window with these parts, if so. */
function untold(
  parts: readonly Pick<MeasuredValue, "kind">[],
  withdrawnAtMs: readonly number[],
): MedianValue | undefined {
  if (parts.some(({ kind }) => kind === "withheld"))
    return { kind: "withheld" };
  return withdrawnAtMs.length > 0
    ? { kind: "withdrawn", atMs: Math.max(...withdrawnAtMs) }
    : undefined;
}

const EFFECT_PIECE = 500;
const MERGE_BATCH = 200;

function* medianIn(
  tx: Queries,
  reader: MeasurementReader,
  startMs: number,
  endMs: number,
  nowMs: number,
  openings = openingsOf(tx),
): Generator<void, MedianValue> {
  const sight = sightOf(tx, reader, nowMs, TOTALS_CAPABILITIES);
  if ("ok" in sight) return { kind: "withheld" };
  const { totalSight } = totalsSightOf(tx, sight);
  const merges = partitionsOf(tx, "merge")
    .filter((partition) => sight.seesPartition(partition))
    .flatMap((partition) => mergesOf(tx, partition, startMs, endMs));
  if (merges.length > 0) yield;
  const cycles: Total[] = [];
  for (let i = 0; i < merges.length; i += MERGE_BATCH) {
    cycles.push(
      ...mergeCycles(
        tx,
        "",
        startMs,
        endMs,
        openings,
        merges.slice(i, i + MERGE_BATCH),
      ),
    );
    yield;
  }
  if (
    cycles.some(
      ({ boundary }) => totalSight.of(boundaryOf(boundary)) !== "visible",
    )
  )
    return { kind: "withheld" };
  const hidden = untold(
    [],
    cycles.flatMap(({ withdrawnAtMs }) => withdrawnAtMs ?? []),
  );
  if (hidden) return hidden;
  const stated = cycles.filter(({ stats }) => stats.count === 1);
  const medianMs = medianOf(stated.map(({ stats }) => stats.total));
  const missing = cycles.length - stated.length;
  return medianMs === undefined
    ? { kind: "absent", missing }
    : { kind: "measured", medianMs, count: stated.length, missing };
}

export interface CycleQuery {
  readonly days: 7 | 14;
  /** The start of the window's last day. The caller names it, so that the days
   * are its own also when midnight passes meanwhile. */
  readonly lastDayMs: number;
  readonly median: boolean;
}

/** The cycle times of each day of a window, the oldest first, and their median
 * when it is asked for. */
export function readCycleTimes(
  tx: Queries,
  reader: MeasurementReader,
  { days, lastDayMs, median }: CycleQuery,
  nowMs: number,
) {
  const startMs = lastDayMs - (days - 1) * DAY_MS;
  const openings = openingsOf(tx);
  const series: (readonly MeasuredGroup[])[] = [];
  for (let day = 0; day < days; day += 1) {
    const answer = readTotals(
      tx,
      reader,
      {
        resolution: "day",
        startMs: startMs + day * DAY_MS,
        measure: "cycle-time-ms",
      },
      nowMs,
      openings,
    );
    if (!answer.ok) return answer;
    series.push(answer.groups);
  }
  if (!median) return { ok: true, series } as const;
  const values = series.flat().map(({ value }) => value);
  return {
    ok: true,
    series,
    median:
      untold(
        values,
        values.flatMap((value) =>
          value.kind === "withdrawn" ? [value.atMs] : [],
        ),
      ) ??
      completeWorkRead(
        medianIn(tx, reader, startMs, lastDayMs + DAY_MS, nowMs, openings),
      ),
  } as const;
}

export interface KeptOpenings {
  committed(writes: readonly RowWrite[], serial: bigint): void;
  forSnapshot(tx: Queries, repos: readonly string[]): Generator<void, Openings>;
}

function* scanOpeningRange(
  tx: Queries,
  from: number,
  to: number,
  target: Map<string, string[]>,
) {
  for (let a = from; a < to; a += EFFECT_PIECE) {
    for (const { workId, pullId } of openedPullsInRange(
      tx,
      a,
      Math.min(to, a + EFFECT_PIECE),
    )) {
      const list = target.get(workId);
      if (!list) target.set(workId, [pullId]);
      else if (!list.includes(pullId)) list.push(pullId);
    }
    yield;
  }
}

function* refreshDirtyOpenings(
  tx: Queries,
  byWork: Map<string, string[]>,
  dirty: readonly string[],
) {
  for (let i = 0; i < dirty.length; i += MERGE_BATCH) {
    const chunk = dirty.slice(i, i + MERGE_BATCH);
    const found = Map.groupBy(openedByIndex(tx, chunk), (o) => o.workId);
    for (const id of chunk) {
      const pulls = [...new Set((found.get(id) ?? []).map((o) => o.pullId))];
      if (pulls.length) byWork.set(id, pulls);
      else byWork.delete(id);
    }
    yield;
  }
}

function invertOpenings(byWork: ReadonlyMap<string, readonly string[]>) {
  const byPull = new Map<string, string[]>();
  for (const [w, pulls] of byWork) {
    for (const p of pulls) {
      const ids = byPull.get(p);
      if (ids) ids.push(w);
      else byPull.set(p, [w]);
    }
  }
  return byPull;
}

function openingCursor(tx: Queries, repos: readonly string[]) {
  const row = first<{ g: string; s: bigint | null; r: bigint }>(
    tx,
    sql`SELECT (SELECT instance_id||':'||generation FROM instance_root WHERE singleton=1) AS g,
        (SELECT serial FROM recovery_position WHERE singleton=1) AS s,
        (SELECT COALESCE(max(rowid),0) FROM effect) AS r`,
  );
  return {
    stamp: `${row?.g ?? ""}:${repos.join("\0")}`,
    serial: row?.s ?? 0n,
    top: storedInteger(row?.r ?? 0n, "effect rowid"),
  };
}

/** Per-Hub index of confirmed `pr-open` effects, warmed in `rowid` slices. */
export function keptOpenings(): KeptOpenings {
  let byWork = new Map<string, string[]>();
  let byPull = new Map<string, string[]>();
  let [stamp, serial, maxRowid, loaded, resetAt] = ["", -1n, 0, false, 0n];
  const pending = new Map<string, bigint>();
  return {
    committed(writes, at) {
      for (const w of writes) {
        const repoPart =
          w.table === "partition_head" &&
          String((w.after ?? w.before)?.p).startsWith("repo:");
        if (repoPart) resetAt = at;
        else {
          const id = changedOpeningWork(w);
          if (id) pending.set(id, at);
        }
      }
      if (pending.size > EFFECT_PIECE) {
        pending.clear();
        resetAt = at;
      }
    },
    *forSnapshot(tx, repos) {
      const cur = openingCursor(tx, repos);
      const stale =
        !loaded ||
        stamp !== cur.stamp ||
        resetAt > serial ||
        cur.serial < serial;
      let changed = false;
      if (stale) {
        const next = new Map<string, string[]>();
        yield* scanOpeningRange(tx, 0, cur.top, next);
        byWork = next;
        loaded = true;
        changed = true;
      } else {
        const dirty = [...pending.keys()];
        if (dirty.length) {
          yield* refreshDirtyOpenings(tx, byWork, dirty);
          changed = true;
        }
        if (cur.serial === serial && cur.top > maxRowid) {
          yield* scanOpeningRange(tx, maxRowid, cur.top, byWork);
          changed = true;
        }
      }
      if (changed) byPull = invertOpenings(byWork);
      [stamp, serial, maxRowid] = [cur.stamp, cur.serial, cur.top];
      for (const [id, at] of pending) if (at <= cur.serial) pending.delete(id);
      const snap = byPull;
      return (pullId) => snap.get(pullId) ?? [];
    },
  };
}

/** Sliced read of 7-day or 14-day Health totals, optional median, and first merge. */
export function* readHealthTotals(
  tx: Queries,
  reader: MeasurementReader,
  { days, lastDayMs, median }: CycleQuery,
  nowMs: number,
  kept: KeptOpenings,
) {
  const sight = sightOf(tx, reader, nowMs, TOTALS_CAPABILITIES);
  if ("ok" in sight) return sight;
  const startMs = lastDayMs - (days - 1) * DAY_MS;
  const openings = yield* kept.forSnapshot(tx, partitionsOf(tx, "merge"));
  const series: {
    dayStartMs: number;
    merges: readonly MeasuredGroup[];
    cycleTimeMs: readonly MeasuredGroup[];
    agentDurationMs: readonly MeasuredGroup[];
  }[] = [];
  let [covers, keptFromMs]: [readonly string[], number] = [[], 0];
  for (let day = 0; day < days; day += 1) {
    const dayStartMs = startMs + day * DAY_MS;
    const one = (measure: "cycle-time-ms" | "merges" | "attempt-duration-ms") =>
      readTotals(
        tx,
        reader,
        { resolution: "day", startMs: dayStartMs, measure },
        nowMs,
        openings,
      );
    const [cycles, merges, duration] = [
      one("cycle-time-ms"),
      one("merges"),
      one("attempt-duration-ms"),
    ];
    if (!cycles.ok) return cycles;
    if (!merges.ok) return merges;
    if (!duration.ok) return duration;
    ({ covers, keptFromMs } = merges);
    series.push({
      dayStartMs,
      merges: merges.groups,
      cycleTimeMs: cycles.groups,
      agentDurationMs: duration.groups,
    });
    yield;
  }
  const vals = series.flatMap((d) => d.cycleTimeMs.map((g) => g.value));
  const medianValue = median
    ? (untold(
        vals,
        vals.flatMap((v) => (v.kind === "withdrawn" ? [v.atMs] : [])),
      ) ??
      (yield* medianIn(
        tx,
        reader,
        startMs,
        lastDayMs + DAY_MS,
        nowMs,
        openings,
      )))
    : undefined;
  const firstMerge = readFirstMerge(tx, reader, nowMs);
  if (!firstMerge.ok) return firstMerge;
  yield;
  return {
    ok: true as const,
    covers,
    keptFromMs,
    firstMergeSeenAtMs: firstMerge.atMs,
    series,
    ...(medianValue ? { median: medianValue } : {}),
  };
}
