// Scope: reconcile stored measurement totals when late effect evidence arrives.
// Launch proofs live in `work` and can affect `attempt-duration-ms` (same
// partition) and `cycle-time-ms` on `repo:*` merges (reconciled by repo upkeep).
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { openedByWork } from "../publication.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { RowWrite, StoredCells } from "../row-changes.ts";
import { workIdOf } from "../work-id.ts";
import { boundaryReader } from "./boundary.ts";
import { changeUpkeep } from "./change-upkeep.ts";
import { countedSql, fields, newestSql, readEvidence, wrote } from "./model.ts";
import { dayOf, horizons } from "./periods.ts";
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
    readonly withdrawnAtMs: number | null;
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
  // A purge ended it, and nothing is stored of it.
  if (total.withdrawnAtMs !== null) return false;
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

interface MergeKey {
  readonly eventId: string;
  readonly revision: number;
}

interface MergeDay {
  readonly start: number;
  readonly remaining: Iterator<MergeKey>;
  readonly pending?: readonly MergeKey[];
  readonly totals: ReadonlyMap<string, Total>;
}

type DayKeys = Map<string, Set<number>>;

interface Sweep {
  through: number;
  retained: number;
  loaded: boolean;
  after?: MergeKey;
  day?: MergeDay;
  readonly keys: Map<number, DayKeys>;
  readonly dirty: Set<number>;
  readonly inputs: Map<number, Set<string>>;
}

function markDay(sweep: Sweep, day: number) {
  if (sweep.day?.start === day) delete sweep.day;
  if (day < sweep.through && day >= sweep.retained) sweep.dirty.add(day);
}

function markInputs(sweep: Sweep, workId: string) {
  for (const [day, ids] of sweep.inputs)
    if (ids.has(workId)) markDay(sweep, day);
}

function keepKey(sweep: Sweep, day: number, key: MergeKey, live: boolean) {
  if (day < sweep.retained) return;
  const keys = sweep.keys.get(day) ?? new Map<string, Set<number>>();
  const revisions = keys.get(key.eventId) ?? new Set<number>();
  if (live) revisions.add(key.revision);
  else revisions.delete(key.revision);
  if (revisions.size > 0) keys.set(key.eventId, revisions);
  else keys.delete(key.eventId);
  if (keys.size > 0) sweep.keys.set(day, keys);
  else sweep.keys.delete(day);
}

function* keysOf(keys: DayKeys | undefined) {
  for (const [eventId, revisions] of keys ?? [])
    for (const revision of revisions) yield { eventId, revision };
}

function takeKeys(remaining: Iterator<MergeKey>): MergeKey[] {
  const keys: MergeKey[] = [];
  while (keys.length < MERGES_PER_STEP) {
    const next = remaining.next();
    if (next.done) break;
    keys.push(next.value);
  }
  return keys;
}

/** Discover keys without testing dates before the limit. The only range is
 * the landed primary key, so another day's rows cannot lengthen a page. */
function loadMergeKeys(tx: Queries, partition: string, sweep: Sweep) {
  const { after } = sweep;
  const later = after
    ? sql`AND (o.event_id,o.revision)>(${after.eventId},${after.revision})`
    : sql.empty();
  const page = tx.all<{ event_id: string; revision: bigint; at: bigint }>(
    sql`SELECT o.event_id,o.revision,${countedSql} AS at
      FROM observation AS o ${mergeKey}
      WHERE o.p=${partition} AND o.source='forge-landed' ${later}
      ORDER BY o.event_id,o.revision LIMIT ${MERGES_PER_STEP}`,
  );
  for (const { event_id, revision, at } of page) {
    const key = {
      eventId: event_id,
      revision: storedInteger(revision, "merge revision", 1),
    };
    keepKey(sweep, dayOf(storedInteger(at, "merge time")), key, true);
    sweep.after = key;
  }
  if (page.length < MERGES_PER_STEP) {
    sweep.loaded = true;
    delete sweep.after;
  }
}

function mergePage(tx: Queries, partition: string, keys: readonly MergeKey[]) {
  return readEvidence(
    tx,
    newestSql,
    sql`json_each(${canonicalJson(keys.map(({ eventId, revision }) => [eventId, revision]))}) AS k
      CROSS JOIN observation AS o ${mergeKey}
      ON o.p=${partition} AND o.source='forge-landed'
      AND o.event_id=json_extract(k.value,'$[0]') AND o.revision=json_extract(k.value,'$[1]')`,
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

function openingProofChanged({ before, after }: RowWrite) {
  return (
    (before?.status !== after?.status ||
      before?.evidence !== after?.evidence ||
      before?.target_body !== after?.target_body) &&
    (opened(before) || opened(after))
  );
}

export const changedOpeningWork = (w: RowWrite): string | undefined => {
  const row = w.after ?? w.before;
  if (!row) return undefined;
  const hit =
    w.table === "effect"
      ? openingProofChanged(w)
      : openingLinkChanged(w.table, w.before, w.after);
  return hit ? String(row.work_id) : undefined;
};

function forgetExpiredDays(sweep: Sweep, dailyMs: number) {
  if (sweep.retained >= dailyMs) return;
  sweep.retained = dailyMs;
  if (sweep.day && sweep.day.start < dailyMs) delete sweep.day;
  for (const day of sweep.dirty) if (day < dailyMs) sweep.dirty.delete(day);
  for (const day of sweep.inputs.keys())
    if (day < dailyMs) sweep.inputs.delete(day);
  for (const day of sweep.keys.keys())
    if (day < dailyMs) sweep.keys.delete(day);
}

function checkNewlyClosedDays(sweep: Sweep, through: number) {
  if (sweep.through >= through) return;
  for (const day of sweep.keys.keys())
    if (day >= sweep.through && day < through) sweep.dirty.add(day);
  sweep.through = through;
}

function settleCycleDay(
  tx: Queries,
  partition: string,
  day: number,
  nowMs: number,
  totals: ReadonlyMap<string, Total>,
): boolean {
  if (totals.size === 0) return false;
  const boundaries = changedCycleBoundaries(tx, partition, day, totals);
  return (
    boundaries.length > 0 &&
    wrote(tx, () =>
      settleMergeDay(tx, partition, day, nowMs, totals, boundaries),
    )
  );
}

/** Revisit settled cycle times after a committed change to something they
 * count. A restart discovers the inputs again. Incomplete days stay in memory
 * and only a whole day's figures can reach the recovery log. */
export function cycleUpkeep() {
  const sweeps = new Map<string, Sweep>();
  const openingChanges = new Set<string>();
  let openings: Openings | undefined;
  const changes = changeUpkeep((tx) => (openings ??= openingsOf(tx)));

  function reset() {
    changes.reset();
    sweeps.clear();
    openingChanges.clear();
    openings = undefined;
  }

  function markLanded(row: StoredCells, live: boolean) {
    const partition = String(row.p);
    const sweep = sweeps.get(partition);
    if (!sweep || typeof row.binding !== "string") return;
    const workId = workIdOf({ partition, item: row.binding });
    if (workId) markInputs(sweep, workId);
    const at = row.occurred_ms ?? row.observed_ms;
    if (
      typeof at !== "number" ||
      typeof row.event_id !== "string" ||
      typeof row.revision !== "number"
    )
      return;
    const active = sweep.day;
    if (active && sweep.keys.get(active.start)?.has(row.event_id))
      markDay(sweep, active.start);
    const day = dayOf(at);
    keepKey(
      sweep,
      day,
      { eventId: row.event_id, revision: row.revision },
      live,
    );
    markDay(sweep, day);
  }

  function markWork(workId: string) {
    for (const sweep of sweeps.values()) markInputs(sweep, workId);
  }

  function markOpening(workId: string) {
    if (sweeps.size > 0) openingChanges.add(workId);
    openings = undefined;
    if (openingChanges.size > MAX_PENDING_OPENINGS) reset();
  }

  function markEffect(write: RowWrite, row: StoredCells) {
    if (openingProofChanged(write)) markOpening(String(row.work_id));
    if (
      row.effect_kind === "launch" &&
      startOf(write.before) !== startOf(write.after)
    )
      markWork(String(row.work_id));
  }

  function markTrackerBoundary({ before, after }: RowWrite, row: StoredCells) {
    if (
      String(row.p).startsWith("tracker:") &&
      (before?.repo ?? null) !== (after?.repo ?? null)
    )
      reset();
  }

  function markLandedChange({ before, after }: RowWrite) {
    if (before?.source === "forge-landed") markLanded(before, false);
    if (after?.source === "forge-landed") markLanded(after, true);
  }

  function markWorkLink({ table, before, after }: RowWrite, workId: string) {
    if (openingLinkChanged(table, before, after)) markOpening(workId);
    if (table === "offer") markWork(workId);
  }

  function committed(writes: readonly RowWrite[]) {
    changes.committed(writes);
    for (const write of writes) {
      const row = write.after ?? write.before;
      if (!row) continue;
      switch (write.table) {
        case "observation":
          markLandedChange(write);
          break;
        case "source_item":
          markTrackerBoundary(write, row);
          break;
        case "effect":
          markEffect(write, row);
          break;
        default:
          markWorkLink(write, String(row.work_id));
      }
    }
  }

  function checkOpeningChanges(tx: Queries) {
    const orders = [...openingChanges.values().take(MERGES_PER_STEP)];
    const pulls = openedByWork(tx, orders).map(({ pullId }) => pullId);
    for (const id of new Set([...orders, ...pulls])) markWork(id);
    for (const order of orders) openingChanges.delete(order);
  }

  function countDay(
    tx: Queries,
    partition: string,
    nowMs: number,
    sweep: Sweep,
    start: number,
  ) {
    const day = sweep.day ?? {
      start,
      remaining: keysOf(sweep.keys.get(start)),
      totals: new Map<string, Total>(),
    };
    const keys = day.pending ?? takeKeys(day.remaining);
    // Keep an unread page if SQLite refuses a read or calculation throws.
    sweep.day = { ...day, pending: keys };
    const rows = keys.length > 0 ? mergePage(tx, partition, keys) : [];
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
    sweep.day = { start, remaining: day.remaining, totals };
    if (keys.length === MERGES_PER_STEP) return;
    // Revisit this page after the durable write is confirmed.
    if (settleCycleDay(tx, partition, start, nowMs, totals)) return;
    delete sweep.day;
    sweep.dirty.delete(start);
  }

  function advance(tx: Queries, partition: string, nowMs: number): boolean {
    if (!partition.startsWith("repo:")) return false;
    if (openingChanges.size > 0) {
      checkOpeningChanges(tx);
      return true;
    }
    const { dayMs } = progressOf(tx, partition);
    const { dailyMs } = horizons(nowMs);
    const sweep: Sweep = sweeps.get(partition) ?? {
      through: dailyMs,
      retained: dailyMs,
      loaded: false,
      keys: new Map(),
      dirty: new Set(),
      inputs: new Map(),
    };
    sweeps.set(partition, sweep);
    forgetExpiredDays(sweep, dailyMs);
    if (!sweep.loaded) {
      loadMergeKeys(tx, partition, sweep);
      return true;
    }
    checkNewlyClosedDays(sweep, dayMs);
    const start = sweep.day?.start ?? sweep.dirty.values().next().value;
    if (start === undefined) return false;
    countDay(tx, partition, nowMs, sweep, start);
    return true;
  }

  return { advance, keepChanges: changes.advance, committed, reset };
}
