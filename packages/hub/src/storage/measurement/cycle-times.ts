// Scope: how long merged pull requests took, for each day of a window and as one
// median over the whole window. The median comes from the merges themselves,
// since the figures of days cannot give it. It is never told where the total of
// a day is not: a median of fewer merges would look like that of all of them.
import type { Queries } from "../connection.ts";
import {
  boundaryOf,
  type MeasurementReader,
  sightOf,
  TOTALS_CAPABILITIES,
} from "./boundary.ts";
import { DAY_MS } from "./periods.ts";
import {
  type MeasuredGroup,
  type MeasuredValue,
  partitionsOf,
  readTotals,
  totalsSightOf,
} from "./reads.ts";
import { openingsOf } from "./samples.ts";
import { medianOf } from "./stats.ts";
import { mergeCycles } from "./totals.ts";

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

function medianIn(
  tx: Queries,
  reader: MeasurementReader,
  startMs: number,
  endMs: number,
  nowMs: number,
): MedianValue {
  const sight = sightOf(tx, reader, nowMs, TOTALS_CAPABILITIES);
  if ("ok" in sight) return { kind: "withheld" };
  const { totalSight } = totalsSightOf(tx, sight);
  const openings = openingsOf(tx);
  const cycles = partitionsOf(tx, "merge")
    .filter((partition) => sight.seesPartition(partition))
    .flatMap((partition) =>
      mergeCycles(tx, partition, startMs, endMs, openings),
    );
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
      ) ?? medianIn(tx, reader, startMs, lastDayMs + DAY_MS, nowMs),
  } as const;
}
