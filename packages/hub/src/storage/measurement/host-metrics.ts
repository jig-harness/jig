// Scope: what one host did in the last 24 hours. Any input that is missing, or
// that the reader may not see, leaves the whole answer empty. So does a purge
// in that time, because nobody can tell any more what it removed.
import type { HostMetrics24h } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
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

/** The middle duration, or undefined as soon as one attempt states none. */
function medianDuration(attempts: readonly Evidence[]): number | undefined {
  const durations = attempts.map(
    ({ details }) => fields(details.execution)?.durationMs,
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

/** The share of the host's slots in use, over all its status samples. */
function slotUse(
  tx: Queries,
  hostId: string,
  nowMs: number,
): number | undefined {
  const samples = tx
    .all<{ details: string }>(
      sql`SELECT o.details FROM observation AS o WHERE o.p=${hostPartition(hostId)} AND o.source='host-status'
        AND ${countedSql}>${nowMs - DAY_MS} AND ${countedSql}<=${nowMs}`,
    )
    .map(({ details }) => {
      const payload = fields(fields(parseStoredJson(details))?.payload);
      const { availableSlots: free, totalSlots: all } = payload ?? {};
      return typeof free === "number" && typeof all === "number"
        ? { used: Math.max(0, all - free), all }
        : undefined;
    });
  if (!samples.every((sample) => sample !== undefined)) return undefined;
  const all = samples.reduce((sum, sample) => sum + sample.all, 0);
  const used = samples.reduce((sum, sample) => sum + sample.used, 0);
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

/** Left out as soon as one attempt did not say which tokens it used. */
function tokenSummary(tx: Queries, attempts: readonly Evidence[]) {
  const used = attempts.map((attempt) => tokenLines(tx, attempt));
  if (used.some((lines) => lines.length === 0)) return {};
  const lines = used.flat();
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
  const medianAttemptDurationMs = medianDuration(attempts);
  const slotUtilizationPct = slotUse(tx, hostId, nowMs);
  if (
    !whole ||
    medianAttemptDurationMs === undefined ||
    slotUtilizationPct === undefined
  )
    return null;
  const ended = (outcome: string) =>
    attempts.filter(({ details }) => details.outcome === outcome).length;
  return {
    completedAttempts: ended("completed"),
    failedAttempts: ended("failed"),
    abortedAttempts: ended("aborted"),
    medianAttemptDurationMs,
    slotUtilizationPct,
    ...tokenSummary(tx, attempts),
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
