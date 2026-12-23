// Scope: host slot occupancy from the Hub's status records, and the share
// attributable to each model from recorded launches in the observed periods.
import type { HostStatusRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import { publicationOf } from "./publication.ts";
import { hostPartition, parseStoredJson } from "./records.ts";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const KEY = /^[a-z][a-z0-9-]{0,47}$/;
/** A status older than this no longer says how busy the host is now. */
const FRESH_MS = 5 * 60_000;
/** The most models one host lists; the rest share one row. */
export const MAX_MODELS = 24;

export interface UsePeriod {
  readonly sinceMs: number;
  readonly busyMs: number;
  readonly slotMs: number;
  readonly launches: number;
  readonly unmeasured: number;
}

export interface ModelUse {
  readonly model: string | null;
  readonly day: UsePeriod;
  readonly week: UsePeriod;
  readonly kinds: Readonly<Record<string, number>>;
  readonly results: Readonly<Record<string, number>>;
  readonly tokens: number;
  readonly tokenLaunches: number;
}

export interface HostUse {
  readonly hostId: string;
  readonly label: string;
  readonly slots: number;
  readonly busyNow: number | null;
  readonly usableSlots: number | null;
  readonly availableSlots: number | null;
  readonly limitedBy: string | null;
  readonly reportedAtMs: number | null;
  readonly day: UsePeriod;
  readonly week: UsePeriod;
  readonly models: readonly ModelUse[];
}

export interface AccountUse {
  readonly hosts: readonly HostUse[];
  readonly waitingForHost: number;
  readonly waitingForApproval: number;
}

interface LaunchRow {
  readonly host_id: string;
  readonly boot: string;
  readonly status: string;
  readonly terminal: string | null;
  readonly proposed: bigint | number;
  readonly consumed_ms: bigint;
  readonly evidence: string;
  readonly line_model: string | null;
  readonly stage: string | null;
  readonly launch_model: string | null;
  readonly run_model: string | null;
  readonly tokens: bigint | number | null;
}

/** One launch reduced to what the figures need. */
export interface Launch {
  readonly hostId: string;
  readonly boot?: string;
  readonly model: string | null;
  readonly kind: string;
  readonly result: string;
  readonly startMs: number;
  /** Undefined when the attempt ended without a recorded exit. */
  readonly endMs: number | undefined;
  readonly tokens: number | undefined;
}

const keyOf = (value: string | null | undefined, fallback: string) => {
  const key = (value ?? "").split(/[.:]/)[0]?.toLowerCase() ?? "";
  return KEY.test(key) ? key : fallback;
};

function launchOf(row: LaunchRow, nowMs: number): Launch {
  const evidence = parseStoredJson(row.evidence) as {
    startedAtMs?: unknown;
    appliedProof?: { exitedAtMs?: unknown };
  };
  const consumed = storedInteger(row.consumed_ms, "launch time");
  const startMs =
    typeof evidence.startedAtMs === "number" ? evidence.startedAtMs : consumed;
  const exited = evidence.appliedProof?.exitedAtMs;
  const open = row.terminal === null;
  const proposed = Number(row.proposed) > 0;
  const running = open && !proposed && row.status === "running";
  return {
    hostId: row.host_id,
    boot: row.boot,
    model: row.line_model ?? row.run_model ?? row.launch_model,
    kind: keyOf(row.stage, "unknown"),
    result: open
      ? proposed
        ? "finished"
        : running
          ? "running"
          : "pending"
      : keyOf(row.terminal, "other"),
    startMs,
    endMs: typeof exited === "number" ? exited : running ? nowMs : undefined,
    tokens: row.tokens === null ? undefined : Number(row.tokens),
  };
}

const overlaps = ({ startMs, endMs }: Launch, fromMs: number, nowMs: number) =>
  (endMs ?? startMs) >= fromMs && startMs <= nowMs;

interface CapacitySpan {
  readonly boot: string;
  readonly start: number;
  readonly end: number;
  readonly slots: number;
  readonly busy: number;
}

/** Spans join consecutive reports, so their ends rise with their starts: the
 * spans that end by `fromMs` form a prefix, found by halving instead of walked. */
function firstEndingAfter(spans: readonly CapacitySpan[], fromMs: number) {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((spans[middle] as CapacitySpan).end <= fromMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function observedTime(
  spans: readonly CapacitySpan[],
  fromMs: number,
  toMs: number,
  field?: "slots" | "busy",
  boot?: string,
): number {
  let time = 0;
  for (
    let index = firstEndingAfter(spans, fromMs);
    index < spans.length;
    index++
  ) {
    const span = spans[index] as CapacitySpan;
    if (span.start >= toMs) break;
    if (boot !== undefined && span.boot !== boot) continue;
    time +=
      Math.max(0, Math.min(toMs, span.end) - Math.max(fromMs, span.start)) *
      (field === undefined ? 1 : span[field]);
  }
  return time;
}

/** The busy time of launches inside [fromMs, nowMs], with the slot time there was. */
export function periodOf(
  launches: readonly Launch[],
  capacity: number | readonly CapacitySpan[],
  fromMs: number,
  nowMs: number,
): UsePeriod {
  let busyMs = 0;
  let count = 0;
  let unmeasured = 0;
  for (const launch of launches) {
    if (!overlaps(launch, fromMs, nowMs)) continue;
    const { startMs, endMs } = launch;
    count += 1;
    if (endMs === undefined) unmeasured += 1;
    else {
      const start = Math.max(startMs, fromMs);
      const end = Math.min(endMs, nowMs);
      busyMs +=
        typeof capacity === "number"
          ? Math.max(0, end - start)
          : observedTime(capacity, start, end, undefined, launch.boot);
    }
  }
  return {
    sinceMs: fromMs,
    busyMs: Math.round(busyMs),
    slotMs:
      typeof capacity === "number"
        ? Math.max(0, capacity * (nowMs - fromMs))
        : observedTime(capacity, fromMs, nowMs, "slots"),
    launches: count,
    unmeasured,
  };
}

const tally = (values: readonly string[]) => {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
};

function modelUse(
  model: string | null,
  own: readonly Launch[],
  capacity: number | readonly CapacitySpan[],
  since: { readonly dayMs: number; readonly weekMs: number },
  nowMs: number,
): ModelUse {
  const counted = own.filter((launch) => launch.tokens !== undefined);
  return {
    model,
    day: periodOf(own, capacity, since.dayMs, nowMs),
    week: periodOf(own, capacity, since.weekMs, nowMs),
    kinds: tally(own.map((launch) => launch.kind)),
    results: tally(own.map((launch) => launch.result)),
    tokens: counted.reduce((sum, launch) => sum + (launch.tokens ?? 0), 0),
    tokenLaunches: counted.length,
  };
}

/** The use of one host's slots by model over the week, busiest first. Past
 * `MAX_MODELS` the least busy models share one row that says how many. */
export function modelsOf(
  launches: readonly Launch[],
  capacity: number | readonly CapacitySpan[],
  since: { readonly dayMs: number; readonly weekMs: number },
  nowMs: number,
): ModelUse[] {
  const inWeek = launches.filter((launch) =>
    overlaps(launch, since.weekMs, nowMs),
  );
  const groups = [...Map.groupBy(inWeek, (launch) => launch.model)]
    .map(([model, own]) => ({
      own,
      use: modelUse(model, own, capacity, since, nowMs),
    }))
    .sort((a, b) => b.use.week.busyMs - a.use.week.busyMs);
  if (groups.length <= MAX_MODELS) return groups.map(({ use }) => use);
  const known = groups.filter(({ use }) => use.model !== null);
  const unknown = groups.find(({ use }) => use.model === null);
  const keep = MAX_MODELS - (unknown ? 2 : 1);
  const rest = known.slice(keep);
  return [
    ...known.slice(0, keep).map(({ use }) => use),
    modelUse(
      `${rest.length} other models`,
      rest.flatMap(({ own }) => own),
      capacity,
      since,
      nowMs,
    ),
    ...(unknown ? [unknown.use] : []),
  ];
}

/** The most effect records one piece looks at, launches or not. */
export const EFFECT_PIECE = 1_000;

/** The launches that touch the window, with what each attempt reported, among
 * the effect records after `afterSequence`, `EFFECT_PIECE` of them at most. */
export const launchesQuery = (sinceMs: number, afterSequence = 0) => sql`
    SELECT a.host_id, a.boot, a.terminal, a.proposal IS NOT NULL AS proposed,
      e.status, e.consumed_ms, e.evidence,
      json_extract(e.target_body,'$.model') AS launch_model,
      -- CROSS JOIN keeps SQLite on the attempt's own observations first: led by
      -- token_line it walked every token line in the partition for each launch.
      (SELECT t.model FROM observation o CROSS JOIN token_line t ON t.p=o.p
          AND t.source=o.source AND t.event_id=o.event_id AND t.revision=o.revision
        WHERE o.p=e.p AND o.work_id=e.work_id AND o.attempt_no=e.attempt_no
        ORDER BY o.observed_ms DESC, t.ordinal LIMIT 1) AS line_model,
      (SELECT t.stage FROM observation o CROSS JOIN token_line t ON t.p=o.p
          AND t.source=o.source AND t.event_id=o.event_id AND t.revision=o.revision
        WHERE o.p=e.p AND o.work_id=e.work_id AND o.attempt_no=e.attempt_no
        ORDER BY o.observed_ms DESC, t.ordinal LIMIT 1) AS stage,
      (SELECT json_extract(o.details,'$.execution.model') FROM observation o
        WHERE o.p=e.p AND o.work_id=e.work_id AND o.attempt_no=e.attempt_no
          AND json_extract(o.details,'$.execution.model') IS NOT NULL
        ORDER BY o.observed_ms DESC LIMIT 1) AS run_model,
      -- An attempt's report counts once, on its last launch.
      CASE WHEN NOT EXISTS (SELECT 1 FROM effect x WHERE x.p=e.p AND x.work_id=e.work_id
        AND x.attempt_no=e.attempt_no AND x.effect_kind='launch' AND x.consumed_ms>e.consumed_ms)
      THEN (SELECT sum(t.input_tokens+t.output_tokens) FROM token_line t
        WHERE (t.p,t.source,t.event_id,t.revision) = (
          SELECT o.p,o.source,o.event_id,o.revision FROM observation o
            WHERE o.p=e.p AND o.work_id=e.work_id AND o.attempt_no=e.attempt_no
              AND EXISTS (SELECT 1 FROM token_line l WHERE l.p=o.p AND l.source=o.source
                AND l.event_id=o.event_id AND l.revision=o.revision)
            ORDER BY o.observed_ms DESC, o.revision DESC LIMIT 1)) END AS tokens
    -- Record order, so a piece starts where the last one ended without a sort.
    FROM effect e NOT INDEXED
      JOIN attempt a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
    WHERE e.p='work' AND e.effect_kind='launch' AND e.consumed_ms IS NOT NULL
      AND (e.consumed_ms>=${sinceMs} OR a.terminal IS NULL
        OR CAST(json_extract(e.evidence,'$.appliedProof.exitedAtMs') AS INTEGER)>=${sinceMs})
      AND e.rowid>${afterSequence} AND e.rowid<=${afterSequence + EFFECT_PIECE}
    ORDER BY e.rowid`;

/** One piece of the launches: those read, and where the next piece starts. */
function launchPiece(
  read: Queries,
  sinceMs: number,
  afterSequence: number,
  nowMs: number,
) {
  const last = storedInteger(
    first<{ top: bigint | null }>(
      read,
      sql`SELECT max(rowid) AS top FROM effect`,
    )?.top ?? 0n,
    "last effect",
  );
  const launches = read
    .all<LaunchRow>(launchesQuery(sinceMs, afterSequence))
    .map((row) => launchOf(row, nowMs));
  const next = afterSequence + EFFECT_PIECE;
  return { launches, next: next < last ? next : undefined };
}

type Status = HostStatusRequest["payload"];

interface StatusRow {
  readonly sequence: number;
  readonly at: number;
  readonly boot: string;
  readonly slots: bigint | null;
  readonly busy: bigint | null;
}

/** A host's status reports since `fromMs`, as last read. Reports are only ever
 * added, each with a later rowid, so a later read asks only for newer rows. */
interface KeptHistory {
  readonly enrollment: string;
  readonly fromMs: number;
  readonly rows: readonly StatusRow[];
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

function statusRows(
  read: Queries,
  hostId: string,
  fromMs: number,
  afterSequence: number,
): StatusRow[] {
  return read
    .all<{
      sequence: bigint;
      at: bigint;
      boot: string;
      slots: bigint | null;
      busy: bigint | null;
    }>(sql`
    SELECT o.sequence, o.observed_ms AS at, o.event_id AS boot,
      min(COALESCE(json_extract(o.details,'$.payload.totalSlots'), enrolled), enrolled) AS slots,
      json_extract(o.details,'$.payload.activeAttempts') AS busy
    FROM (SELECT o.*, o.rowid AS sequence,
      (SELECT json_extract(e.body,'$.totalSlots') FROM event_record e
        WHERE e.p='directory' AND e.family='enrollment' AND e.entity=${hostId}
          AND e.occurred_ms<=o.observed_ms ORDER BY e.revision DESC LIMIT 1) AS enrolled
      FROM observation o WHERE o.p=${hostPartition(hostId)} AND o.source='host-status'
        AND o.rowid>${afterSequence} AND o.observed_ms>=${fromMs}) o
    ORDER BY o.observed_ms,o.sequence`)
    .map(({ sequence, at, boot, slots, busy }) => ({
      sequence: Number(sequence),
      at: Number(at),
      boot,
      slots,
      busy,
    }));
}

/** The host's reports since `fromMs`: the kept ones and those added since, or
 * all of them again when the kept ones may no longer hold. */
function statusHistory(
  read: Queries,
  hostId: string,
  fromMs: number,
  kept: KeptHistory | undefined,
): KeptHistory {
  const enrollment = enrollmentMark(read, hostId);
  if (kept && kept.enrollment === enrollment && kept.fromMs <= fromMs) {
    const old = kept.rows;
    const lastSequence = old.reduce(
      (top, { sequence }) => Math.max(top, sequence),
      0,
    );
    const added = statusRows(read, hostId, fromMs, lastSequence);
    const lastAt = old.at(-1)?.at ?? -Infinity;
    if ((added[0]?.at ?? Infinity) >= lastAt) {
      const firstKept = firstAtOrAfter(old, fromMs);
      return {
        enrollment,
        fromMs,
        rows:
          added.length || firstKept ? [...old.slice(firstKept), ...added] : old,
      };
    }
  }
  return { enrollment, fromMs, rows: statusRows(read, hostId, fromMs, 0) };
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
const firstAtOrAfter = (rows: readonly StatusRow[], ms: number) =>
  firstWhere(rows, (at) => at < ms);
const firstAfter = (rows: readonly StatusRow[], ms: number) =>
  firstWhere(rows, (at) => at <= ms);

/** Only adjacent reports from the same incarnation establish slot time. */
function capacitySpans(history: KeptHistory, nowMs: number): CapacitySpan[] {
  const rows = history.rows.slice(
    firstAtOrAfter(history.rows, history.fromMs),
    firstAfter(history.rows, nowMs),
  );
  return rows.flatMap(({ at, boot, slots, busy }, index): CapacitySpan[] => {
    const next = rows[index + 1];
    if (!next || next.boot !== boot || slots === null) return [];
    const start = at;
    const end = next.at;
    return end > start && end - start <= FRESH_MS
      ? [{ boot, start, end, slots: Number(slots), busy: Number(busy) }]
      : [];
  });
}

function newestStatus(read: Queries, hostId: string, boot: string) {
  const row = first<{ details: string; observed_ms: bigint }>(
    read,
    sql`SELECT details,observed_ms FROM observation
      WHERE p=${hostPartition(hostId)} AND source='host-status' AND event_id=${boot}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const { payload } = parseStoredJson(row.details) as { payload?: Status };
  if (!payload) return undefined;
  return {
    atMs: storedInteger(row.observed_ms, "host status time"),
    busyNow: payload.activeAttempts,
    usableSlots: payload.usableSlots ?? null,
    availableSlots: payload.availableSlots,
    limitedBy: payload.limitedBy ?? null,
    totalSlots: payload.totalSlots,
  };
}

function count(read: Queries, query: ReturnType<typeof sql>, field: string) {
  return storedInteger(first<{ n: bigint }>(read, query)?.n ?? 0n, field);
}

function waitingForApproval(read: Queries, nowMs: number): number {
  return read
    .all<{
      work_id: string;
      attempt_no: bigint;
      generation: bigint;
      proposal: string;
    }>(
      sql`SELECT work_id,attempt_no,generation,proposal FROM attempt WHERE p='work'
      AND terminal IS NULL AND proposal IS NOT NULL`,
    )
    .filter(({ work_id, attempt_no, generation, proposal }) => {
      const publication = publicationOf(
        read,
        work_id,
        Number(attempt_no),
        proposal,
        nowMs,
        Number(generation),
      );
      return publication?.state === "waiting" && !publication.approvedBy;
    }).length;
}

type Enrollment = ReturnType<typeof readEnrollments>[number];

function hostUse(
  read: Queries,
  enrollment: Enrollment,
  own: readonly Launch[],
  history: KeptHistory,
  nowMs: number,
): HostUse {
  const { hostId, boot, label, totalSlots } = enrollment;
  const status = newestStatus(read, hostId, boot);
  const fresh = status && nowMs - status.atMs <= FRESH_MS ? status : undefined;
  const slots = Math.min(status?.totalSlots ?? totalSlots, totalSlots);
  const since = {
    dayMs: Math.max(0, nowMs - DAY_MS),
    weekMs: Math.max(0, nowMs - WEEK_MS),
  };
  const spans = capacitySpans(history, nowMs);
  const observed = (from: number) => ({
    ...periodOf(own, spans, from, nowMs),
    busyMs: observedTime(spans, from, nowMs, "busy"),
  });
  return {
    hostId,
    label,
    slots,
    busyNow: fresh?.busyNow ?? null,
    usableSlots: fresh?.usableSlots ?? null,
    availableSlots: fresh?.availableSlots ?? null,
    limitedBy: fresh?.limitedBy ?? null,
    reportedAtMs: status?.atMs ?? null,
    day: observed(since.dayMs),
    week: observed(since.weekMs),
    models: modelsOf(own, spans, since, nowMs),
  };
}

export function accountUseOperations(read: Queries) {
  /** Each host's status reports as last read: a later read adds only new ones. */
  const histories = new Map<string, KeptHistory>();
  /** The figures in short pieces, each its own read: the launches, then one
   * host at a time, then the waiting work. A caller may let other work run
   * between pieces. */
  function* accountUsePieces(nowMs: number): Generator<void, AccountUse> {
    const weekMs = Math.max(0, nowMs - WEEK_MS);
    const launched: Launch[] = [];
    let next: number | undefined = 0;
    for (let round = 0; next !== undefined; round++) {
      if (round) yield;
      const after: number = next;
      const piece = readQuery(() =>
        launchPiece(read, nowMs - WEEK_MS, after, nowMs),
      );
      launched.push(...piece.launches);
      next = piece.next;
    }
    const byHost = Map.groupBy(launched, (launch) => launch.hostId);
    yield;
    const enrolled = readQuery(() =>
      readEnrollments(read).filter(
        ({ status, role, grantExpiresAtMs }) =>
          status === "active" &&
          role === "dispatcher" &&
          grantExpiresAtMs > nowMs,
      ),
    );
    for (const hostId of histories.keys())
      if (!enrolled.some((host) => host.hostId === hostId))
        histories.delete(hostId);
    const hosts: HostUse[] = [];
    for (const [index, enrollment] of enrolled.entries()) {
      if (index) yield;
      hosts.push(
        readQuery(() => {
          const history = statusHistory(
            read,
            enrollment.hostId,
            weekMs - FRESH_MS,
            histories.get(enrollment.hostId),
          );
          histories.set(enrollment.hostId, history);
          return hostUse(
            read,
            enrollment,
            byHost.get(enrollment.hostId) ?? [],
            history,
            nowMs,
          );
        }),
      );
    }
    yield;
    return readQuery(() => ({
      hosts,
      waitingForHost: count(
        read,
        sql`SELECT count(*) AS n FROM work_order WHERE p='work'
          AND json_extract(eligibility,'$.waitingForHost')=1`,
        "work waiting for a host",
      ),
      waitingForApproval: waitingForApproval(read, nowMs),
    }));
  }
  return {
    accountUsePieces,
    accountUse(nowMs: number): AccountUse {
      const pieces = accountUsePieces(nowMs);
      for (;;) {
        const piece = pieces.next();
        if (piece.done) return piece.value;
      }
    },
  };
}
