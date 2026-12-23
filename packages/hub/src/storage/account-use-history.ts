// Scope: bounded, indexed paging and incremental caching of host-status
// observation rows for `account-use.ts`.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { hostPartition } from "./records.ts";

/** The most status reports, capacity spans, or launch steps one piece takes. */
export const STATUS_PIECE = 1_000;

export interface PieceBudget {
  used: number;
}

export const newBudget = (): PieceBudget => ({ used: 0 });

export function* yieldTurn(budget: PieceBudget): Generator<void> {
  budget.used = 0;
  yield;
}

export function* charge(budget: PieceBudget): Generator<void> {
  if (++budget.used >= STATUS_PIECE) yield* yieldTurn(budget);
}

export interface StatusRow {
  readonly sequence: number;
  readonly at: number;
  readonly boot: string;
  readonly slots: bigint | null;
  readonly busy: bigint | null;
}

interface RawStatusRow {
  readonly sequence: bigint;
  readonly at: bigint;
  readonly boot: string;
  readonly reported_slots: bigint | null;
  readonly enrolled: bigint | null;
  readonly busy: bigint | null;
}

interface StatusCursor {
  readonly at: number;
  readonly sequence: number;
}

/** A host's status reports since `fromMs`, as last read. Reports are only ever
 * added, each with a later rowid while the top observation stays, so a later
 * read asks only for newer rows. */
export interface KeptHistory {
  readonly enrollment: string;
  readonly fromMs: number;
  readonly rows: readonly StatusRow[];
  readonly topSequence: number;
  /** Which observation had `topSequence`: SQLite gives a removed top rowid to
   * the next observation, so a different one there ends the kept rows' use. */
  readonly topMark: string | undefined;
}

/** Changes the slots a stored report counts for: the host's enrollment records. */
function enrollmentMark(read: Queries, hostId: string): string {
  const row = first<{ n: bigint; top: bigint | null }>(
    read,
    sql`SELECT count(*) AS n, max(revision) AS top FROM event_record
      WHERE p='directory' AND family='enrollment' AND entity=${hostId}`,
  );
  return `${row?.n ?? 0}:${row?.top ?? ""}`;
}

const enrolledSlotsSql = (hostId: string) => sql`(
  SELECT json_extract(e.body,'$.totalSlots') FROM event_record e
  WHERE e.p='directory' AND e.family='enrollment' AND e.entity=${hostId}
    AND e.occurred_ms<=o.observed_ms ORDER BY e.revision DESC LIMIT 1
) AS enrolled`;

const statusColumns = (hostId: string) => sql`
  o.rowid AS sequence, o.observed_ms AS at, o.event_id AS boot,
  json_extract(o.details,'$.payload.totalSlots') AS reported_slots,
  json_extract(o.details,'$.payload.activeAttempts') AS busy,
  ${enrolledSlotsSql(hostId)}`;

/** First cold page: seeks `host_status_observed` directly to `(p, fromMs)`. */
export const statusFirstPageQuery = (
  hostId: string,
  fromMs: number,
  limit = STATUS_PIECE,
) => sql`
  SELECT ${statusColumns(hostId)}
  FROM observation o INDEXED BY host_status_observed
  WHERE o.p=${hostPartition(hostId)} AND o.source='host-status'
    AND o.observed_ms>=${fromMs}
  ORDER BY o.observed_ms, o.rowid
  LIMIT ${limit}`;

/** Same-millisecond continuation: seeks `host_status_observed` on `(p, at, rowid)`. */
export const statusSameMsQuery = (
  hostId: string,
  at: number,
  afterSequence: number,
  limit = STATUS_PIECE,
) => sql`
  SELECT ${statusColumns(hostId)}
  FROM observation o INDEXED BY host_status_observed
  WHERE o.p=${hostPartition(hostId)} AND o.source='host-status'
    AND o.observed_ms=${at} AND o.rowid>${afterSequence}
  ORDER BY o.rowid
  LIMIT ${limit}`;

/** Later-millisecond continuation: seeks `host_status_observed` past `(p, at)`. */
export const statusNextMsQuery = (
  hostId: string,
  at: number,
  limit = STATUS_PIECE,
) => sql`
  SELECT ${statusColumns(hostId)}
  FROM observation o INDEXED BY host_status_observed
  WHERE o.p=${hostPartition(hostId)} AND o.source='host-status'
    AND o.observed_ms>${at}
  ORDER BY o.observed_ms, o.rowid
  LIMIT ${limit}`;

/** Warm incremental page: walks a bounded `rowid` slice via the integer primary key. */
export const statusWarmPageQuery = (
  hostId: string,
  fromMs: number,
  afterSequence: number,
  untilSequence: number,
) => sql`
  SELECT ${statusColumns(hostId)}
  FROM observation o NOT INDEXED
  WHERE o.rowid>${afterSequence} AND o.rowid<=${untilSequence}
    AND o.p=${hostPartition(hostId)} AND o.source='host-status'
    AND o.observed_ms>=${fromMs}
  ORDER BY o.rowid`;

function toStatusRow({
  sequence,
  at,
  boot,
  reported_slots,
  enrolled,
  busy,
}: RawStatusRow): StatusRow {
  const slots =
    enrolled === null
      ? null
      : reported_slots === null || enrolled < reported_slots
        ? enrolled
        : reported_slots;
  return {
    sequence: Number(sequence),
    at: Number(at),
    boot,
    slots,
    busy,
  };
}

function readColdPage(
  read: Queries,
  hostId: string,
  fromMs: number,
  after?: StatusCursor,
): StatusRow[] {
  if (after === undefined)
    return read
      .all<RawStatusRow>(statusFirstPageQuery(hostId, fromMs, STATUS_PIECE))
      .map(toStatusRow);
  const same = read
    .all<RawStatusRow>(
      statusSameMsQuery(hostId, after.at, after.sequence, STATUS_PIECE),
    )
    .map(toStatusRow);
  if (same.length >= STATUS_PIECE) return same;
  const later = read
    .all<RawStatusRow>(
      statusNextMsQuery(hostId, after.at, STATUS_PIECE - same.length),
    )
    .map(toStatusRow);
  return same.length ? same.concat(later) : later;
}

const observationTop = (read: Queries) =>
  storedInteger(
    first<{ top: bigint | null }>(
      read,
      sql`SELECT max(rowid) AS top FROM observation`,
    )?.top ?? 0n,
    "last observation",
  );

const observationMark = (read: Queries, sequence: number) =>
  first<{ mark: string }>(
    read,
    sql`SELECT json_array(p,source,event_id,revision) AS mark
      FROM observation WHERE rowid=${sequence}`,
  )?.mark;

function* readColdHistory(
  read: Queries,
  hostId: string,
  fromMs: number,
  budget: PieceBudget,
): Generator<void, { rows: StatusRow[]; topSequence: number }> {
  const rows: StatusRow[] = [];
  const topSequence = observationTop(read);
  let after: StatusCursor | undefined;
  for (;;) {
    const page = readQuery(() => readColdPage(read, hostId, fromMs, after));
    rows.push(...page);
    if (page.length < STATUS_PIECE) break;
    const last = page[page.length - 1] as StatusRow;
    after = { at: last.at, sequence: last.sequence };
    yield* yieldTurn(budget);
  }
  return { rows, topSequence };
}

function* readAddedHistory(
  read: Queries,
  hostId: string,
  fromMs: number,
  lastSequence: number,
  lastAt: number,
  budget: PieceBudget,
): Generator<
  void,
  { added: StatusRow[]; topSequence: number; rebuild: boolean }
> {
  const top = observationTop(read);
  const added: StatusRow[] = [];
  let prevAt = lastAt;
  for (let cursor = lastSequence; cursor < top; cursor += STATUS_PIECE) {
    const until = Math.min(top, cursor + STATUS_PIECE);
    const page = readQuery(() =>
      read
        .all<RawStatusRow>(statusWarmPageQuery(hostId, fromMs, cursor, until))
        .map(toStatusRow),
    );
    for (const row of page) {
      if (row.at < prevAt)
        return { added: [], topSequence: lastSequence, rebuild: true };
      prevAt = row.at;
      added.push(row);
    }
    if (until < top) yield* yieldTurn(budget);
  }
  return { added, topSequence: Math.max(lastSequence, top), rebuild: false };
}

function* copyRows(
  target: StatusRow[],
  source: readonly StatusRow[],
  start: number,
  budget: PieceBudget,
): Generator<void> {
  for (let index = start; index < source.length; index++) {
    target.push(source[index] as StatusRow);
    yield* charge(budget);
  }
}

function firstWhere(rows: readonly StatusRow[], past: (at: number) => boolean) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (past((rows[middle] as StatusRow).at)) low = middle + 1;
    else high = middle;
  }
  return low;
}

export const firstAtOrAfter = (rows: readonly StatusRow[], ms: number) =>
  firstWhere(rows, (at) => at < ms);
export const firstAfter = (rows: readonly StatusRow[], ms: number) =>
  firstWhere(rows, (at) => at <= ms);

/** The host's reports since `fromMs`: the kept ones and those added since, or
 * all of them again when the kept ones may no longer hold. */
export function* statusHistoryPieces(
  read: Queries,
  hostId: string,
  fromMs: number,
  kept: KeptHistory | undefined,
  budget: PieceBudget,
): Generator<void, KeptHistory> {
  const enrollment = readQuery(() => enrollmentMark(read, hostId));
  const markOf = (sequence: number) =>
    readQuery(() => observationMark(read, sequence));
  if (
    kept &&
    kept.enrollment === enrollment &&
    kept.fromMs <= fromMs &&
    kept.rows.length &&
    kept.topMark === markOf(kept.topSequence)
  ) {
    const old = kept.rows;
    const last = old[old.length - 1] as StatusRow;
    const delta = yield* readAddedHistory(
      read,
      hostId,
      fromMs,
      kept.topSequence,
      last.at,
      budget,
    );
    if (!delta.rebuild) {
      const { topSequence } = delta;
      const topMark = markOf(topSequence);
      const firstKept = firstAtOrAfter(old, fromMs);
      if (!delta.added.length && !firstKept)
        return { enrollment, fromMs, rows: old, topSequence, topMark };
      const rows: StatusRow[] = [];
      yield* copyRows(rows, old, firstKept, budget);
      yield* copyRows(rows, delta.added, 0, budget);
      return { enrollment, fromMs, rows, topSequence, topMark };
    }
    yield* yieldTurn(budget);
  }
  const fresh = yield* readColdHistory(read, hostId, fromMs, budget);
  return { enrollment, fromMs, ...fresh, topMark: markOf(fresh.topSequence) };
}
