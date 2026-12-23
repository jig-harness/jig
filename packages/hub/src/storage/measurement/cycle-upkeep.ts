// Scope: reconcile stored measurement totals when late effect evidence arrives.
// Launch proofs live in `work` and can affect `attempt-duration-ms` (same
// partition) and `cycle-time-ms` on `repo:*` merges (reconciled by repo upkeep).
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "../connection.ts";
import { openedByWork } from "../publication.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { RowWrite, StoredCells } from "../row-changes.ts";
import { workIdOf } from "../work-id.ts";
import { boundaryReader } from "./boundary.ts";
import {
  countedSql,
  type Evidence,
  fields,
  newestSql,
  readEvidence,
  wrote,
} from "./model.ts";
import { DAY_MS, dayOf, horizons } from "./periods.ts";
import {
  changeOf,
  evidenceChanged,
  progressOf,
  settleMergeDay,
  trimmedOf,
} from "./publish.ts";
import { encodeStats } from "./stats.ts";
import { type Openings, openingsOf } from "./samples.ts";
import {
  mergeTotals,
  storedTotals,
  sumTotals,
  type Total,
  totalKey,
} from "./totals.ts";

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
  now: ReadonlyMap<string, Total>,
): string[] {
  const trimmed = trimmedOf(tx, partition, day);
  const held = new Map(
    storedTotals(
      tx,
      partition,
      sql`resolution='day' AND start_ms=${day} AND measure='cycle-time-ms'`,
    ).map((total) => [totalKey(total), total]),
  );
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

const MERGES_PER_STEP = 16;
const MAX_PENDING_OPENINGS = 500;
// The time index would walk every source (including check history) in the
// date range. The primary key starts at this repository's landed facts.
const mergeKey = sql`INDEXED BY sqlite_autoindex_observation_1`;

interface MergeDay {
  readonly start: number;
  readonly after?: Pick<Evidence, "eventId" | "revision">;
  readonly totals: ReadonlyMap<string, Total>;
}

interface Sweep {
  next: number;
  retained: number;
  day?: MergeDay;
  readonly dirty: Set<number>;
  readonly inputs: Map<number, Set<string>>;
}

function markDay(sweep: Sweep, day: number) {
  if (sweep.day?.start === day) delete sweep.day;
  if (day < sweep.next) sweep.dirty.add(day);
}

function markInputs(sweep: Sweep, workId: string) {
  for (const [day, ids] of sweep.inputs)
    if (ids.has(workId)) markDay(sweep, day);
}

function nextMergeDay(
  tx: Queries,
  partition: string,
  from: number,
  until: number,
) {
  const found = first<{ at: bigint | null }>(
    tx,
    sql`SELECT min(${countedSql}) AS at FROM observation AS o ${mergeKey}
      WHERE o.p=${partition} AND o.source='forge-landed'
      AND ${countedSql}>=${from} AND ${countedSql}<${until}`,
  );
  return found?.at == null
    ? undefined
    : dayOf(storedInteger(found.at, "merge time"));
}

function mergePage(tx: Queries, partition: string, { start, after }: MergeDay) {
  const later = after
    ? sql`AND (o.event_id,o.revision)>(${after.eventId},${after.revision})`
    : sql.empty();
  return readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='forge-landed'
      AND ${countedSql}>=${start} AND ${countedSql}<${start + DAY_MS}
      ${later} AND ${newestSql}
      ORDER BY o.event_id,o.revision LIMIT ${MERGES_PER_STEP}`,
    mergeKey,
  );
}

const startOf = (row: StoredCells | null) =>
  typeof row?.evidence === "string"
    ? fields(parseStoredJson(row.evidence))?.startedAtMs
    : undefined;

const opened = (row: StoredCells | null) =>
  row?.effect_kind === "forge.write" &&
  (row.status === "confirmed-applied" || row.status === "operator-resolved") &&
  typeof row.target_body === "string" &&
  fields(parseStoredJson(row.target_body))?.action === "pr-open";

/** A stored opening also uses its attempt and the offer that created it. */
function openingLinkChanged(
  table: string,
  before: StoredCells | null,
  after: StoredCells | null,
) {
  if (!before) return false;
  switch (table) {
    case "attempt":
      return before.host_id !== after?.host_id;
    case "attempt_recovery":
      return before.offer_id !== after?.offer_id;
    case "offer":
      return before.payload !== after?.payload;
    default:
      return false;
  }
}

/** Revisit settled cycle times after a committed change to something they
 * count. A restart discovers the inputs again. Incomplete days stay in memory
 * and only a whole day's figures can reach the recovery log. */
export function cycleUpkeep() {
  const sweeps = new Map<string, Sweep>();
  const openingChanges = new Set<string>();
  let openings: Openings | undefined;

  function reset() {
    sweeps.clear();
    openingChanges.clear();
    openings = undefined;
  }

  function markLanded(row: StoredCells) {
    const partition = String(row.p);
    const sweep = sweeps.get(partition);
    if (!sweep || typeof row.binding !== "string") return;
    const workId = workIdOf({ partition, item: row.binding });
    if (workId) markInputs(sweep, workId);
    const at = row.occurred_ms ?? row.observed_ms;
    if (typeof at === "number") markDay(sweep, dayOf(at));
  }

  function committed(writes: readonly RowWrite[]) {
    for (const { table, before, after } of writes) {
      const row = after ?? before;
      if (!row) continue;
      if (table === "observation" && row.source === "forge-landed") {
        if (before) markLanded(before);
        if (after) markLanded(after);
      }
      if (
        table === "source_item" &&
        String(row.p).startsWith("tracker:") &&
        (before?.repo ?? null) !== (after?.repo ?? null)
      ) {
        reset();
        return;
      }
      if (
        openingLinkChanged(table, before, after) ||
        (table === "effect" &&
          (opened(before) || opened(after)) &&
          (before?.status !== after?.status ||
            before?.evidence !== after?.evidence ||
            before?.target_body !== after?.target_body))
      ) {
        if (sweeps.size > 0) openingChanges.add(String(row.work_id));
        openings = undefined;
        if (openingChanges.size > MAX_PENDING_OPENINGS) {
          reset();
          return;
        }
      }
      if (
        table === "offer" ||
        (table === "effect" &&
          row.effect_kind === "launch" &&
          startOf(before) !== startOf(after))
      ) {
        const workId = String(row.work_id);
        for (const sweep of sweeps.values()) markInputs(sweep, workId);
      }
    }
  }

  function advance(tx: Queries, partition: string, nowMs: number): boolean {
    if (!partition.startsWith("repo:")) return false;
    if (openingChanges.size > 0) {
      const orders = [...openingChanges.values().take(MERGES_PER_STEP)];
      const pulls = openedByWork(tx, orders).map(({ pullId }) => pullId);
      const inputs = new Set([...orders, ...pulls]);
      for (const sweep of sweeps.values())
        for (const id of inputs) markInputs(sweep, id);
      for (const order of orders) openingChanges.delete(order);
      return true;
    }
    const { dayMs } = progressOf(tx, partition);
    const { dailyMs } = horizons(nowMs);
    const sweep: Sweep = sweeps.get(partition) ?? {
      next: dailyMs,
      retained: dailyMs,
      dirty: new Set(),
      inputs: new Map(),
    };
    sweeps.set(partition, sweep);
    if (sweep.retained < dailyMs) {
      sweep.retained = dailyMs;
      if (sweep.day && sweep.day.start < dailyMs) delete sweep.day;
      for (const day of sweep.dirty) if (day < dailyMs) sweep.dirty.delete(day);
      for (const day of sweep.inputs.keys())
        if (day < dailyMs) sweep.inputs.delete(day);
    }
    const dirty = sweep.dirty.values().next().value;
    if (dirty === undefined && sweep.next >= dayMs) return false;
    const start =
      sweep.day?.start ??
      dirty ??
      nextMergeDay(tx, partition, Math.max(sweep.next, dailyMs), dayMs);
    if (start === undefined) {
      sweep.next = dayMs;
      return false;
    }
    const day = sweep.day ?? { start, totals: new Map<string, Total>() };
    const rows = mergePage(tx, partition, day);
    const inputs = sweep.inputs.get(start) ?? new Set<string>();
    sweep.inputs.set(start, inputs);
    const totals = sumTotals([
      ...day.totals.values(),
      ...mergeTotals(
        tx,
        partition,
        start,
        (pullId) => {
          openings ??= openingsOf(tx);
          const related = openings(pullId);
          inputs.add(pullId);
          for (const workId of related) inputs.add(workId);
          return related;
        },
        rows,
      ).values(),
    ]);
    const last = rows.at(-1);
    if (last && rows.length === MERGES_PER_STEP) {
      sweep.day = { start, after: last, totals };
      return true;
    }
    if (totals.size > 0) {
      const boundaries = changedCycleBoundaries(tx, partition, start, totals);
      if (
        boundaries.length > 0 &&
        wrote(tx, () =>
          settleMergeDay(tx, partition, start, nowMs, totals, boundaries),
        )
      )
        return true; // Revisit this page after the durable write is confirmed.
    }
    delete sweep.day;
    sweep.dirty.delete(start);
    sweep.next = Math.max(sweep.next, start + DAY_MS);
    return true;
  }

  return { advance, committed, reset };
}
