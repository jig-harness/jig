// Scope: what one host did in the last 24 hours. A missing duration or slot
// reading leaves that figure unknown. A hidden or purged attempt withholds
// the machine's totals because the reader cannot see the whole day's work.
import type { HostMetrics24h } from "@jig/protocol/contract";
import { sql, type SQL } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "../connection.ts";
import { canonicalJson, hostPartition, parseStoredJson } from "../records.ts";
import {
  boundaryReader,
  maySee,
  type MeasurementReader,
  type Sight,
  sightOf,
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

/** Which items the attempts of one outcome that ended on a host in the last
 * 24 hours belong to, with how many attempts each, as the day's counts read
 * them. Only attempts the reader may see are named. Whether any other attempt
 * of the window stays unnamed says `partial`; no count of those is given.
 * While a purge stands in the window the day's figures are withheld, and so
 * is every item behind them.
 *
 * The day is answered as one row: the visible items as a JSON object, and
 * whether anything at all stayed unnamed. Reading one row per item made a
 * filtered `work.list` read more rows than the unfiltered list. */
function endedWorkOf(
  tx: Queries,
  hostId: string,
  outcome: EndedOutcome,
  sight: Sight,
  nowMs: number,
) {
  if (purgedSince(tx, nowMs - DAY_MS))
    return { attempts: new Map<string, number>(), partial: true };
  // A boundary shows only when it is a non-empty list of names, all of which
  // the reader may see, as `sight.of` judges it. The stored boundary, when
  // there is one, replaces the repositories of the offers; the offers with
  // their forge partitions are always judged as well. A `repo:` name counts
  // only among the partitions and any other only among the names, so one list
  // of both answers it, in words that PostgreSQL takes as well.
  const shownNames = JSON.stringify([
    ...sight.visible.partitions.filter((name) => name.startsWith("repo:")),
    ...sight.visible.names.filter(
      (name) => name !== "" && !name.startsWith("repo:"),
    ),
  ]);
  const visible = (column: SQL) => sql`(CASE WHEN json_valid(${column}) THEN
    json_type(${column})='array'
    AND json_array_length(${column})>0
    AND NOT EXISTS (
      SELECT 1 FROM json_each(${column}) AS b
      WHERE b.type<>'text'
        OR b.value NOT IN (SELECT value FROM json_each(${shownNames})))
  ELSE 1=0 END)`;
  const sourceVisible = visible(
    sql`CASE WHEN e.boundary IS NOT NULL THEN e.boundary ELSE f.inputs END`,
  );
  const qualifiedVisible = visible(sql`f.qualified`);
  // Group by work and recorded boundary before reducing to one summary row.
  // An offer input without a repository reads as an empty string.
  const [summary] = tx.all<{
    items: string | null;
    partial: bigint | number;
    invalid_boundary: string | null;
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
      FROM repos GROUP BY work_id),
    shown AS (SELECT e.work_id,SUM(e.attempts) AS attempts
      FROM ended AS e LEFT JOIN offered AS f ON f.work_id=e.work_id
      WHERE e.work_id IS NOT NULL AND e.attempts>0
        AND ${sourceVisible} AND ${qualifiedVisible}
      GROUP BY e.work_id)
    SELECT
      (SELECT json_group_array(json_array(work_id,attempts)) FROM shown) AS items,
      (SELECT e.boundary FROM ended AS e
        WHERE e.work_id IS NOT NULL AND e.attempts>0 AND e.boundary IS NOT NULL
          AND CASE WHEN json_valid(e.boundary) THEN
            json_type(e.boundary)<>'array'
              OR EXISTS (SELECT 1 FROM json_each(e.boundary) WHERE type<>'text')
            ELSE 1=1 END
        LIMIT 1) AS invalid_boundary,
      EXISTS (
        SELECT 1 FROM ended AS e LEFT JOIN offered AS f ON f.work_id=e.work_id
        WHERE e.work_id IS NULL OR e.disputed>0
          OR (e.attempts>0 AND NOT (${sourceVisible} AND ${qualifiedVisible}))
      ) AS partial`,
  );
  // Decode the corrupt sample with the same error as an individual stored row.
  storedBoundary(summary?.invalid_boundary ?? null);
  const items = parseStoredJson(summary?.items ?? "[]");
  if (
    !Array.isArray(items) ||
    !items.every(
      (item) =>
        Array.isArray(item) && item.length === 2 && typeof item[0] === "string",
    )
  )
    throw new HubStorageError("invalid-database", "invalid ended work");
  const attempts = new Map(
    items.map(([workId, count]: [string, unknown]) => [
      workId,
      storedInteger(count, "observation count"),
    ]),
  );
  return { attempts, partial: Boolean(summary?.partial) };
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
