// Scope: what one host did in the last 24 hours. A missing duration or slot
// reading leaves that figure unknown. A hidden or purged attempt withholds
// the machine's totals because the reader cannot see the whole day's work.
import type { HostMetrics24h } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "../connection.ts";
import { canonicalJson, hostPartition, parseStoredJson } from "../records.ts";
import {
  type Boundary,
  boundaryReader,
  maySee,
  type MeasurementReader,
  type Sight,
  sightOf,
  union,
} from "./boundary.ts";
import { purgedSince } from "./erased.ts";
import {
  countedSql,
  type Evidence,
  fields,
  newestSql,
  readEvidence,
  storedBoundary,
} from "./model.ts";
import { DAY_MS } from "./periods.ts";
import { type TokenLine, tokenLines } from "./run-parts.ts";
import { isDisputed } from "./samples.ts";

const finished = (tx: Queries, hostId: string, nowMs: number) =>
  readEvidence(
    tx,
    sql`o.p='work' AND ${countedSql}>${nowMs - DAY_MS} AND ${countedSql}<=${nowMs}
      AND o.source=${canonicalJson(["host", hostId])} AND ${newestSql}`,
  ).filter(
    ({ kind, details }) => kind === "run" && details.resultKind === "terminal",
  );

/** Every newest report of the attempt that this one ends. A host that proposes a
 * result says there how long the agent ran and what it used, and its last
 * report only how the attempt ended. The `+` keeps SQLite off the index that is
 * sorted by time, where it would walk every report ever kept to find these few. */
const reportsOfAttempt = (tx: Queries, last: Evidence): Reports =>
  last.workId === null || last.attempt === null
    ? [last]
    : [
        last,
        ...readEvidence(
          tx,
          sql`o.p='work' AND o.work_id=${last.workId} AND o.attempt_no=${last.attempt}
            AND o.source=${last.source} AND (o.event_id<>${last.eventId} OR o.run_id IS NOT ${last.runId}) AND ${newestSql}
            ORDER BY +${countedSql} DESC`,
        ).filter(({ kind }) => kind === "run"),
      ];

/** How long the agent of an attempt ran by the Hub's own record of its launch:
 * a run that failed proposes nothing, so no report of it states a duration. */
function launchedFor(
  tx: Queries,
  { workId, attempt }: Evidence,
): number | undefined {
  const launch = first<{ evidence: string; consumed_ms: bigint | null }>(
    tx,
    sql`SELECT evidence,consumed_ms FROM effect WHERE p='work' AND work_id=${workId}
      AND attempt_no=${attempt} AND effect_kind='launch' AND consumed_ms IS NOT NULL
      AND json_extract(evidence,'$.appliedProof.exitedAtMs') IS NOT NULL
      ORDER BY consumed_ms DESC LIMIT 1`,
  );
  if (!launch) return undefined;
  const evidence = fields(parseStoredJson(launch.evidence));
  const endedAtMs = fields(evidence?.appliedProof)?.exitedAtMs;
  const startedAtMs = evidence?.startedAtMs ?? Number(launch.consumed_ms);
  return typeof endedAtMs === "number" && typeof startedAtMs === "number"
    ? Math.min(DAY_MS, Math.max(0, endedAtMs - startedAtMs))
    : undefined;
}

type Reports = readonly [last: Evidence, ...before: Evidence[]];

/** The middle duration, or undefined as soon as nobody knows one of them. A day
 * without an attempt has a zero, as the counts beside it say. */
function medianDuration(
  tx: Queries,
  attempts: readonly Reports[],
): number | undefined {
  if (attempts.length === 0) return 0;
  const durations = attempts.map(
    (reports) =>
      reports
        .map(({ details }) => fields(details.execution)?.durationMs)
        .find((ms) => typeof ms === "number") ?? launchedFor(tx, reports[0]),
  );
  if (!durations.every((ms) => typeof ms === "number")) return undefined;
  const sorted = durations.sort((a, b) => a - b);
  const middle = sorted.length / 2;
  const [low, high] = [
    sorted[Math.ceil(middle) - 1],
    sorted[Math.floor(middle)],
  ];
  return low === undefined || high === undefined
    ? undefined
    : Math.round((low + high) / 2);
}

/** The share of the host's slots in use, weighted by the time each status held. */
function slotUse(
  tx: Queries,
  hostId: string,
  nowMs: number,
): number | undefined {
  const since = nowMs - DAY_MS;
  const samples = tx
    .all<{ details: string; at_ms: bigint; boot: string }>(
      sql`SELECT o.details,o.event_id AS boot,${countedSql} AS at_ms FROM observation AS o
        WHERE o.p=${hostPartition(hostId)} AND o.source='host-status' AND ${countedSql}<=${nowMs}
          AND (${countedSql}>${since} OR ${countedSql}=(
            SELECT MAX(COALESCE(occurred_ms,observed_ms)) FROM observation
            WHERE p=${hostPartition(hostId)} AND source='host-status'
              AND COALESCE(occurred_ms,observed_ms)<=${since}
          ))
        ORDER BY ${countedSql},o.observed_ms,o.event_id,o.revision`,
    )
    .map(({ details, at_ms, boot }) => {
      const payload = fields(fields(parseStoredJson(details))?.payload);
      const { availableSlots: free, totalSlots: all } = payload ?? {};
      return typeof free === "number" && typeof all === "number"
        ? { atMs: Number(at_ms), used: Math.max(0, all - free), all, boot }
        : undefined;
    });
  if (!samples.every((sample) => sample !== undefined)) return undefined;
  const weighted = samples.flatMap((sample, index) => {
    const next = samples[index + 1];
    // A later sample from the same boot bounds the observed capacity window.
    if (!next || next.boot !== sample.boot) return [];
    const duration = Math.max(0, next.atMs - Math.max(since, sample.atMs));
    return duration > 0 ? [{ ...sample, duration }] : [];
  });
  const all = weighted.reduce(
    (sum, sample) => sum + sample.all * sample.duration,
    0,
  );
  const used = weighted.reduce(
    (sum, sample) => sum + sample.used * sample.duration,
    0,
  );
  return all > 0 ? (100 * used) / all : undefined;
}

type TokenCount =
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens";

/** One sum, or none as soon as one line leaves the count out. */
function tokenSum<Name extends TokenCount>(
  lines: readonly TokenLine[],
  name: Name,
): { [N in Name]?: number } {
  const counts = lines.map((line) => line[name]);
  if (!counts.every((count) => count !== null)) return {};
  const sum = counts.reduce((held, count) => held + count, 0);
  return { [name]: sum } as { [N in Name]?: number };
}

/** What the attempts that reported their tokens used together. A run that failed
 * reports none, so a host with one failure would otherwise show nothing all day.
 * Left out when no attempt reported any. */
function tokenSummary(tx: Queries, attempts: readonly Reports[]) {
  const lines = attempts.flatMap(
    (reports) =>
      reports
        .map((report) => tokenLines(tx, report))
        .find(({ length }) => length > 0) ?? [],
  );
  if (attempts.length > 0 && lines.length === 0) return {};
  const { inputTokens = 0 } = tokenSum(lines, "inputTokens");
  const { outputTokens = 0 } = tokenSum(lines, "outputTokens");
  return {
    tokenSummary: {
      inputTokens,
      outputTokens,
      ...tokenSum(lines, "cacheReadTokens"),
      ...tokenSum(lines, "cacheWriteTokens"),
    },
  };
}

function metricsOf(
  tx: Queries,
  hostId: string,
  sight: Sight,
  nowMs: number,
): HostMetrics24h | null {
  const attempts = finished(tx, hostId, nowMs);
  const boundaries = boundaryReader(tx);
  const whole =
    !purgedSince(tx, nowMs - DAY_MS) &&
    attempts.every(
      (attempt) => !isDisputed(attempt) && maySee(sight, boundaries, attempt),
    );
  if (!whole) return null;
  const reports = attempts.map((attempt) => reportsOfAttempt(tx, attempt));
  const medianAttemptDurationMs = medianDuration(tx, reports) ?? null;
  const slotUtilizationPct = slotUse(tx, hostId, nowMs) ?? null;
  if (slotUtilizationPct === null && attempts.length === 0) return null;
  const ended = (outcome: string) =>
    attempts.filter(({ details }) => details.outcome === outcome).length;
  return {
    completedAttempts: ended("completed"),
    failedAttempts: ended("failed"),
    abortedAttempts: ended("aborted"),
    medianAttemptDurationMs,
    slotUtilizationPct,
    ...tokenSummary(tx, reports),
  };
}

export function readHostMetrics(
  tx: Queries,
  reader: MeasurementReader,
  hostId: string,
  nowMs: number,
) {
  const sight = sightOf(tx, reader, nowMs);
  if ("ok" in sight) return sight;
  return { ok: true, metrics: metricsOf(tx, hostId, sight, nowMs) } as const;
}

export type EndedOutcome = "completed" | "failed" | "aborted";

/** The repositories that the inputs of a work order's offers belong to now, as
 * `workBoundary` reads them (or qualified by their forge partitions), or
 * unknown. */
function inputBoundary(stored: string | null): Boundary {
  const names = stored === null ? [] : parseStoredJson(stored);
  return Array.isArray(names) &&
    names.every((name) => typeof name === "string" && name !== "")
    ? union([names as string[]])
    : [];
}

/** Which items the attempts of one outcome that ended on a host in the last
 * 24 hours belong to, with how many attempts each, as the day's counts read
 * them. Only attempts the reader may see are named. Whether any other attempt
 * of the window stays unnamed says `partial`; no count of those is given.
 * While a purge stands in the window the day's figures are withheld, and so
 * is every item behind them. */
function endedWorkOf(
  tx: Queries,
  hostId: string,
  outcome: EndedOutcome,
  sight: Sight,
  nowMs: number,
) {
  if (purgedSince(tx, nowMs - DAY_MS))
    return { attempts: new Map<string, number>(), partial: true };
  // `finished` and both of `maySee`'s input boundaries in one read, a row per
  // work order and recorded boundary. An input without a repository reads as ''.
  const ended = tx.all<{
    work_id: string | null;
    boundary: string | null;
    attempts: bigint;
    disputed: bigint;
    inputs: string | null;
    qualified: string | null;
  }>(
    sql`WITH ended AS (SELECT o.work_id,o.boundary,
        SUM(json_type(o.details,'$.disputedBy') IS NULL) AS attempts,
        SUM(json_type(o.details,'$.disputedBy') IS NOT NULL) AS disputed
      FROM observation AS o WHERE o.p='work' AND ${countedSql}>${nowMs - DAY_MS}
        AND ${countedSql}<=${nowMs} AND o.source=${canonicalJson(["host", hostId])}
        AND substr(o.event_id,1,10)='["result",'
        AND json_extract(o.details,'$.resultKind')='terminal'
        AND json_extract(o.details,'$.outcome')=${outcome} AND ${newestSql}
      GROUP BY o.work_id,o.boundary),
    inputs AS (SELECT DISTINCT f.work_id,json_extract(i.value,'$.partition') AS part,
        json_extract(i.value,'$.target') AS target
      FROM offer AS f,json_each(f.payload,'$.inputs') AS i
      WHERE f.p='work' AND f.work_id IN (SELECT work_id FROM ended)),
    repos AS (SELECT n.work_id,
        CASE WHEN n.part NOT LIKE 'repo:%' THEN
          (SELECT s.repo FROM source_item AS s WHERE s.p=n.part AND s.item=n.target)
        WHEN json_type(substr(n.part,6),'$[1]')='text'
          THEN json_extract(substr(n.part,6),'$[1]') END AS repo,
        CASE WHEN n.part NOT LIKE 'repo:%' THEN
          (SELECT s.repo FROM source_item AS s WHERE s.p=n.part AND s.item=n.target)
        WHEN json_type(substr(n.part,6),'$[1]')='text' THEN n.part END AS qualified
      FROM inputs AS n),
    offered AS (SELECT work_id,json_group_array(DISTINCT coalesce(repo,'')) AS inputs,
        json_group_array(DISTINCT coalesce(qualified,'')) AS qualified
      FROM repos GROUP BY work_id)
    SELECT e.work_id,e.boundary,e.attempts,e.disputed,f.inputs,f.qualified
    FROM ended AS e LEFT JOIN offered AS f ON f.work_id=e.work_id`,
  );
  let partial = false;
  const attempts = new Map<string, number>();
  for (const { work_id: workId, disputed, ...row } of ended) {
    if (disputed > 0n) partial = true;
    if (row.attempts === 0n) continue;
    const inputs = inputBoundary(row.inputs);
    if (
      workId === null ||
      sight.of(storedBoundary(row.boundary) ?? inputs) !== "visible" ||
      sight.of(inputBoundary(row.qualified)) !== "visible"
    ) {
      partial = true;
      continue;
    }
    attempts.set(
      workId,
      (attempts.get(workId) ?? 0) +
        storedInteger(row.attempts, "observation count"),
    );
  }
  return { attempts, partial };
}

export function readEndedWork(
  tx: Queries,
  reader: MeasurementReader,
  hostId: string,
  outcome: EndedOutcome,
  nowMs: number,
) {
  const sight = sightOf(tx, reader, nowMs);
  if ("ok" in sight) return sight;
  return {
    ok: true,
    ...endedWorkOf(tx, hostId, outcome, sight, nowMs),
  } as const;
}
