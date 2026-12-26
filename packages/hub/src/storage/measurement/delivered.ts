// Scope: what each delivered change used in inference. A delivered change is a
// pull request that an attempt of the Hub opened and that was merged. Its
// attempts are those of the issue's work up to the one that opened it, and
// those of the pull request's own work: repairs and follow-ups. Only reports
// that name their run count, for only they say input without the cached part;
// a change with any attempt that stated less is counted, but not measured.
import {
  DELIVERY_STAGES,
  type DeliveryStage,
  type DeliveryStageFigures,
  type DeliverySpread,
  MAX_RECENT_DELIVERIES,
} from "@jig/protocol/delivered-usage";
import { sql } from "drizzle-orm/sql";
import { type Queries, type refuse, storedInteger } from "../connection.ts";
import {
  agentRunOf,
  type OpenedPull,
  openedPullsInParts,
  READ_PART,
} from "../publication.ts";
import { canonicalJson } from "../records.ts";
import { workIdOf } from "../work-id.ts";
import {
  type Boundary,
  boundaryReader,
  type MeasurementReader,
  type Sight,
  sightOf,
  TOTALS_CAPABILITIES,
  union,
} from "./boundary.ts";
import { isPurged } from "./erased.ts";
import { type Evidence, fields, newestSql, readEvidence } from "./model.ts";
import { DAY_MS, horizons } from "./periods.ts";
import { tokenLines } from "./run-parts.ts";
import { isDisputed } from "./samples.ts";
import { medianOf } from "./stats.ts";

type Stage = Exclude<DeliveryStage, "all">;

const STAGE_OF: Readonly<Record<string, Stage>> = {
  pickup: "pickup",
  "ci.repair": "repair",
  "conflict.resolve": "repair",
  "review.respond": "repair",
  "followup.execute": "follow-up",
};

/** What one attempt used, or why its counts are not whole. */
interface AttemptUse {
  readonly stage: Stage | undefined;
  /** Every count stated, by a report that names its run, for the whole run. */
  readonly complete: boolean;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly modelCalls: number | null;
}

interface Delivery {
  readonly repo: string;
  readonly prNumber: number;
  readonly mergedAtMs: number;
  readonly attempts: readonly AttemptUse[];
}

interface DeliveredAnswer {
  readonly ok: true;
  readonly covers: readonly string[];
  readonly withheld: number;
  readonly beyondKept: number;
  readonly stages: readonly DeliveryStageFigures[];
  readonly recent: readonly {
    readonly repo: string;
    readonly prNumber: number;
    readonly mergedAtMs: number;
    readonly attempts: number;
    readonly complete: boolean;
    readonly totalTokens: number | null;
  }[];
}

const NOT_COUNTED: Omit<AttemptUse, "stage"> = {
  complete: false,
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  modelCalls: null,
};

function stageOf(tx: Queries, workId: string, attempt: number) {
  const row = tx.all<{ workflow: string | null }>(
    sql`SELECT json_extract(target_body,'$.workflow') AS workflow FROM effect
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND effect_kind='launch'
      LIMIT 1`,
  )[0];
  return row?.workflow ? STAGE_OF[row.workflow] : undefined;
}

/** The report that counts the run: the terminal one, unless only the proposal
 * states its tokens. */
export function countingReport(tx: Queries, workId: string, attempt: number) {
  const events = ["terminal", "proposal"].map((kind) =>
    canonicalJson(["result", workId, attempt, kind]),
  );
  const reports = readEvidence(
    tx,
    sql`o.p='work' AND o.work_id=${workId} AND o.attempt_no=${attempt}
      AND o.event_id IN (${events[0]},${events[1]}) AND o.run_id IS NOT NULL AND ${newestSql}
      ORDER BY o.source,o.run_id`,
    sql`observation AS o INDEXED BY work_history`,
  ).filter((report) => !isDisputed(report));
  const ordered = events.flatMap((event) =>
    reports.filter((report) => report.eventId === event),
  );
  for (const report of ordered) {
    const lines = tokenLines(tx, report);
    if (lines.length > 0) return { report, lines };
  }
  return undefined;
}

function attemptUse(tx: Queries, workId: string, attempt: number): AttemptUse {
  const stage = stageOf(tx, workId, attempt);
  const counted = countingReport(tx, workId, attempt);
  if (!counted) return { stage, ...NOT_COUNTED };
  const { report, lines } = counted;
  const sum = (pick: (line: (typeof lines)[number]) => number | null) =>
    lines.reduce<number | null>((total, line) => {
      const value = pick(line);
      return total === null || value === null ? null : total + value;
    }, 0);
  const cacheRead = sum((line) => line.cacheReadTokens);
  const cacheWrite = sum((line) => line.cacheWriteTokens);
  const calls = fields(report.details.usage)?.modelCalls;
  return {
    stage,
    complete:
      report.coverage === "complete" &&
      cacheRead !== null &&
      cacheWrite !== null,
    inputTokens: sum((line) => line.inputTokens) ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheWriteTokens: cacheWrite ?? 0,
    outputTokens: sum((line) => line.outputTokens) ?? 0,
    modelCalls:
      typeof calls === "number" && Number.isSafeInteger(calls) ? calls : null,
  };
}

const attemptsOf = (tx: Queries, workId: string): number[] =>
  tx
    .all<{ attempt_no: bigint }>(
      sql`SELECT attempt_no FROM attempt WHERE p='work' AND work_id=${workId} ORDER BY attempt_no`,
    )
    .map(({ attempt_no }) =>
      storedInteger(attempt_no, "attempt.attempt_no", 1),
    );

/** The attempts that went into a pull request: the issue's own up to the one
 * that opened it, after any that opened an earlier one, then the pull's. */
function deliveringAttempts(
  tx: Queries,
  pullId: string,
  opening: OpenedPull,
  openedBy: ReadonlyMap<string, readonly number[]>,
) {
  const before = (openedBy.get(opening.workId) ?? []).filter(
    (attempt) => attempt < opening.attempt,
  );
  const after = Math.max(0, ...before);
  return [
    ...attemptsOf(tx, opening.workId)
      .filter((attempt) => attempt > after && attempt <= opening.attempt)
      .map((attempt) => [opening.workId, attempt] as const),
    ...attemptsOf(tx, pullId).map((attempt) => [pullId, attempt] as const),
  ];
}

const sumOf = (
  uses: readonly AttemptUse[],
  pick: (use: AttemptUse) => number,
) => uses.reduce((total, use) => total + pick(use), 0);

const totalOf = (uses: readonly AttemptUse[]) =>
  sumOf(
    uses,
    (use) =>
      use.inputTokens +
      use.cacheReadTokens +
      use.cacheWriteTokens +
      use.outputTokens,
  );

function spread(values: readonly number[]): DeliverySpread {
  const median = medianOf(values);
  if (median === undefined) return null;
  return { median, min: Math.min(...values), max: Math.max(...values) };
}

function figuresOf(
  stage: DeliveryStage,
  deliveries: readonly Delivery[],
): DeliveryStageFigures {
  const parts = deliveries
    .map(({ attempts }) =>
      attempts.filter((use) => stage === "all" || use.stage === stage),
    )
    .filter((uses) => uses.length > 0);
  const whole = parts.filter((uses) => uses.every((use) => use.complete));
  const of = (pick: (use: AttemptUse) => number) =>
    spread(whole.map((uses) => sumOf(uses, pick)));
  // Calls are not part of completeness: a program may state no calls at all.
  const called = whole.filter((uses) =>
    uses.every((use) => use.modelCalls !== null),
  );
  return {
    stage,
    deliveries: parts.length,
    complete: whole.length,
    attempts: spread(whole.map((uses) => uses.length)),
    inputTokens: of((use) => use.inputTokens),
    cacheReadTokens: of((use) => use.cacheReadTokens),
    cacheWriteTokens: of((use) => use.cacheWriteTokens),
    outputTokens: of((use) => use.outputTokens),
    totalTokens: spread(whole.map(totalOf)),
    modelCalls: spread(
      called.map((uses) => sumOf(uses, (use) => use.modelCalls ?? 0)),
    ),
    calledChanges: called.length,
  };
}

/** Whether an attempt began before the evidence that upkeep keeps: its report
 * may be gone, and the change would look as if it had stated less. */
const startedBefore = (
  tx: Queries,
  attempts: readonly (readonly [string, number])[],
  keptFromMs: number,
) =>
  attempts.some(
    ([workId, attempt]) =>
      (agentRunOf(tx, workId, attempt)?.startedAtMs ?? keptFromMs) < keptFromMs,
  );

/** Every partition that holds observations, found by seeking the key once per
 * partition rather than reading the table. */
const observedPartitions = sql`WITH RECURSIVE seen(p) AS (
    SELECT min(p) FROM observation
    UNION ALL SELECT (SELECT min(p) FROM observation WHERE p>seen.p) FROM seen
    WHERE seen.p IS NOT NULL
  ) SELECT p FROM seen WHERE p IS NOT NULL`;

/** The first merge of each pull request in the window, as the forge said it.
 * Naming every partition lets the key lead to the merges alone; the rows come
 * in the order the table holds them, as a read of the whole table gave them.
 * It pauses after each part of them. */
export function* mergesSince(
  tx: Queries,
  sinceMs: number,
  part = READ_PART,
): Generator<void, Evidence[]> {
  const rows = tx
    .all<{ row: bigint }>(
      sql`SELECT o.rowid AS row FROM observation AS o
        WHERE o.p IN (${observedPartitions}) AND o.source='forge-landed'
          AND o.occurred_ms>=${sinceMs} AND ${newestSql} ORDER BY o.rowid`,
    )
    .map(({ row }) => Number(row));
  const first = new Map<string, Evidence>();
  for (let from = 0; from < rows.length; from += part) {
    yield;
    const some = JSON.stringify(rows.slice(from, from + part));
    for (const merge of readEvidence(
      tx,
      sql`o.rowid IN (SELECT value FROM json_each(${some})) ORDER BY o.rowid`,
    )) {
      if (isDisputed(merge) || merge.occurredAtMs === null) continue;
      const key = `${merge.partition} ${merge.binding}`;
      const seen = first.get(key);
      if (!seen || (seen.occurredAtMs ?? 0) > merge.occurredAtMs)
        first.set(key, merge);
    }
  }
  return [...first.values()].sort(
    (a, b) => (b.occurredAtMs ?? 0) - (a.occurredAtMs ?? 0),
  );
}

interface Joined {
  readonly openings: ReadonlyMap<string, readonly OpenedPull[]>;
  readonly openedBy: ReadonlyMap<string, readonly number[]>;
  readonly boundaries: ReturnType<typeof boundaryReader>;
  readonly sight: Sight;
  readonly keptFromMs: number;
}

/** One merge as a delivered change, or why it is not shown as one. */
function deliveryOf(
  tx: Queries,
  merge: Evidence,
  { openings, openedBy, boundaries, sight, keptFromMs }: Joined,
): Delivery | "none" | "withheld" | "beyond-kept" {
  const pullId = workIdOf({ partition: merge.partition, item: merge.binding });
  const opening = pullId ? openings.get(pullId)?.at(-1) : undefined;
  if (!pullId || !opening) return "none";
  const attempts = deliveringAttempts(tx, pullId, opening, openedBy);
  const works = [...new Set(attempts.map(([workId]) => workId))];
  const own = boundaries.of(merge);
  const scoped: Boundary = union([
    own,
    ...works.map((workId) => boundaries.qualifiedInputs(workId)),
  ]);
  const seen = sight.of(scoped);
  if (seen === "hidden") return "none";
  if (seen !== "visible") return "withheld";
  const mergedAtMs = merge.occurredAtMs as number;
  const boundary = union([own, ...works.map(boundaries.ofInputs)]);
  if (isPurged(tx, boundary, mergedAtMs)) return "none";
  if (startedBefore(tx, attempts, keptFromMs)) return "beyond-kept";
  return {
    repo: opening.repoId,
    prNumber: Number(pullId.split(":").at(-1)),
    mergedAtMs,
    attempts: attempts.map(([workId, attempt]) =>
      attemptUse(tx, workId, attempt),
    ),
  };
}

/** This pauses after each part of the openings and merges that it reads, and
 * after every merge it follows up, which costs some statements.
 * Only a reader that is pinned to one position may let others in there. */
export function* readDeliveredUsage(
  tx: Queries,
  reader: MeasurementReader,
  days: 7 | 14,
  nowMs: number,
): Generator<
  void,
  DeliveredAnswer | ReturnType<typeof refuse<"grant-stale" | "outside-scope">>
> {
  const sight = sightOf(tx, reader, nowMs, TOTALS_CAPABILITIES);
  if (!("covers" in sight)) return sight;
  const opened = yield* openedPullsInParts(tx);
  yield;
  const openedBy = new Map<string, number[]>();
  for (const { workId, attempt } of opened)
    openedBy.set(workId, [...(openedBy.get(workId) ?? []), attempt]);
  const joined: Joined = {
    openings: Map.groupBy(opened, ({ pullId }) => pullId),
    openedBy,
    boundaries: boundaryReader(tx),
    sight,
    keptFromMs: horizons(nowMs).evidenceMs,
  };
  const deliveries: Delivery[] = [];
  const left = { withheld: 0, "beyond-kept": 0, none: 0 };
  for (const merge of yield* mergesSince(tx, nowMs - days * DAY_MS)) {
    yield;
    if (
      merge.partition.startsWith("repo:") &&
      !sight.seesPartition(merge.partition)
    )
      continue;
    const delivery = deliveryOf(tx, merge, joined);
    if (typeof delivery === "string") left[delivery] += 1;
    else deliveries.push(delivery);
  }
  return {
    ok: true,
    covers: sight.covers,
    withheld: left.withheld,
    beyondKept: left["beyond-kept"],
    stages: DELIVERY_STAGES.map((stage) => figuresOf(stage, deliveries)),
    recent: deliveries.slice(0, MAX_RECENT_DELIVERIES).map((delivery) => {
      const complete =
        delivery.attempts.length > 0 &&
        delivery.attempts.every((use) => use.complete);
      return {
        repo: delivery.repo,
        prNumber: delivery.prNumber,
        mergedAtMs: delivery.mergedAtMs,
        attempts: delivery.attempts.length,
        complete,
        totalTokens: complete ? totalOf(delivery.attempts) : null,
      };
    }),
  };
}
