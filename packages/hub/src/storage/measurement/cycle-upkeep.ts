// Scope: reconcile stored measurement totals when late effect evidence arrives.
// Launch proofs live in `work` and can affect `attempt-duration-ms` (same
// partition) and `cycle-time-ms` on `repo:*` merges (reconciled by repo upkeep).
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import { boundaryReader } from "./boundary.ts";
import {
  countedAt,
  countedSql,
  type Evidence,
  newestSql,
  readEvidence,
} from "./model.ts";
import { dayOf, horizons } from "./periods.ts";
import { changeOf, evidenceChanged, progressOf, trimmedOf } from "./publish.ts";
import { encodeStats } from "./stats.ts";
import { type Openings, openingsOf } from "./samples.ts";
import { mergeTotals, storedTotals, totalKey } from "./totals.ts";

/** Reconcile stored `run` totals in `work` when a launch effect gains start or
 * exit evidence after a terminal result was already recorded. */
export function reconcileLaunchRuns(
  tx: Queries,
  workId: string,
  attempt: number,
  nowMs: number,
) {
  const runs = readEvidence(
    tx,
    sql`o.p='work' AND o.work_id=${workId} AND o.attempt_no=${attempt} AND ${newestSql}`,
  );
  if (runs.length === 0) return;
  const boundaries = boundaryReader(tx);
  evidenceChanged(
    tx,
    "work",
    ["run"],
    runs.map((row) => changeOf(boundaries, row)),
    nowMs,
  );
}

function isCycleChanged(
  total: {
    readonly measure: string;
    readonly boundary: string;
    readonly stats: Parameters<typeof encodeStats>[0];
  },
  prior:
    | {
        readonly withdrawnAtMs: number | null;
        readonly stats: Parameters<typeof encodeStats>[0];
      }
    | undefined,
  trimmed: ReadonlySet<string>,
): boolean {
  if (total.measure !== "cycle-time-ms") return false;
  if (trimmed.has(canonicalJson(["merge", total.boundary]))) return false;
  if (prior?.withdrawnAtMs != null) return false;
  return !prior || encodeStats(prior.stats) !== encodeStats(total.stats);
}

/** Boundaries on one settled day whose computed `cycle-time-ms` differs from
 * what is stored (skipping trimmed or already-withdrawn rows). */
function changedCycleBoundaries(
  tx: Queries,
  partition: string,
  day: number,
  openings: Openings,
  merges: readonly Evidence[],
): string[] {
  const trimmed = trimmedOf(tx, partition, day);
  const held = new Map(
    storedTotals(
      tx,
      partition,
      sql`resolution='day' AND start_ms=${day} AND measure='cycle-time-ms'`,
    ).map((total) => [totalKey(total), total]),
  );
  const now = mergeTotals(tx, partition, day, openings, merges);
  const changed = new Set<string>();
  for (const [key, total] of now)
    if (isCycleChanged(total, held.get(key), trimmed))
      changed.add(total.boundary);
  for (const [key, prior] of held)
    if (
      prior.withdrawnAtMs == null &&
      prior.stats.count + prior.stats.missing > 0 &&
      !now.has(key) &&
      !trimmed.has(canonicalJson(["merge", prior.boundary]))
    )
      changed.add(prior.boundary);
  return [...changed];
}

/** Reconcile settled `cycle-time-ms` totals in a repository partition when late
 * launch or PR-opening proofs in `work` change what a merge's cycle time is. It
 * reuses the first read of each retained merge to find changed totals. */
export function reconcileCycleTimes(
  tx: Queries,
  partition: string,
  nowMs: number,
) {
  if (!partition.startsWith("repo:")) return;
  const { dayMs } = progressOf(tx, partition);
  const { dailyMs } = horizons(nowMs);
  if (dayMs <= dailyMs) return;
  const merges = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='forge-landed' AND ${newestSql}
      AND ${countedSql}>=${dailyMs} AND ${countedSql}<${dayMs}`,
  );
  const days = Map.groupBy(merges, (row) => dayOf(countedAt(row)));
  const openings = openingsOf(tx);
  for (const [day, rows] of days) {
    const boundaries = changedCycleBoundaries(
      tx,
      partition,
      day,
      openings,
      rows,
    );
    if (boundaries.length === 0) continue;
    evidenceChanged(
      tx,
      partition,
      ["merge"],
      boundaries.map((boundary) => ({ atMs: day, boundary })),
      nowMs,
    );
  }
}
