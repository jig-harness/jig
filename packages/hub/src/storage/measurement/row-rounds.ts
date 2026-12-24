// Scope: the review rounds that a page of Work rows shows, one short series for
// each pull request. The rounds, their states and who may see them are those of
// `readWorkRounds`. A page takes a fixed number of reads, whatever its length.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { managedPullsOf } from "../publication.ts";
import type { SourceItemRef } from "../source-model.ts";
import { openGap } from "../source-reads.ts";
import { sourceItemOf } from "../work-id.ts";
import {
  itemKey,
  type MeasurementReader,
  ofRepository,
  type Sight,
  sightOf,
  storedBoundaryOr,
  workBoundaries,
} from "./boundary.ts";
import { purgeReader } from "./erased.ts";
import {
  countedSql,
  digestOf,
  type Evidence,
  kindOf,
  newestSql,
  readEvidence,
} from "./model.ts";
import { horizons } from "./periods.ts";
import {
  closedTimeOf,
  commentsByRound,
  currentlyOpenComments,
  findingTimesOf,
  type ForgeStep,
  inSpan,
  pagesUntil,
  pullEndOf,
  pullNumberOf,
  reviewMeasures,
  reviewPagesOf,
  type RoundSpan,
  spansOf,
  threadsOf,
} from "./rounds.ts";

/** The rounds one row shows. The newest ones say what is going on. */
const MAX_ROW_ROUNDS = 20;

/** A measured count, or why there is none. */
export type RowCount = number | "absent" | "withheld" | "withdrawn";

export interface RowRounds {
  /** The pull request that the rounds are of. */
  readonly repositoryId: string;
  readonly prNumber: number;
  /** The target and the rules that withhold counts, for a kept snapshot. */
  readonly visibility: string;
  /** Every round, also those that `newComments` leaves out. */
  readonly count: number;
  /** Set when reads of earlier rounds are no longer kept. */
  readonly keptFromMs?: number;
  /** Of the newest rounds, oldest first. */
  readonly newComments: readonly RowCount[];
  readonly openComments: readonly RowCount[];
  /** Over all rounds. Withheld as soon as one of them is. */
  readonly comments: RowCount;
  /** Some rounds are unread or no longer kept, so there may be more. */
  readonly isPartial?: true;
  /** At the last round that was read. */
  readonly openThreads: RowCount;
  /** That round, when it is not the newest one. */
  readonly openThreadsRound?: number;
}

interface Target {
  readonly pull: SourceItemRef;
  readonly repositoryId: string;
  readonly prNumber: number;
  /** The work whose runs the rounds may rest on. */
  readonly workIds: readonly string[];
}

const pairsOf = (refs: readonly SourceItemRef[]) =>
  sql`(SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]')
    FROM json_each(${JSON.stringify(refs.map(({ partition, item }) => [partition, item]))}))`;

/** Each pull once, as `k`, to seek its records by key. Where the records are
 * grouped by pull, SQLite reads the whole repository for an `IN` instead. */
const eachPull = (refs: readonly SourceItemRef[]) => {
  const pulls = new Map(
    refs.map(({ partition, item }) => [
      itemKey(partition, item),
      [partition, item],
    ]),
  );
  return sql`(SELECT json_extract(value,'$[0]') AS p,json_extract(value,'$[1]') AS item
    FROM json_each(${JSON.stringify([...pulls.values()])})) AS k`;
};

function grouped<T>(rows: readonly T[], keyOf: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** The pull request of each row, where the reader may see one. */
function targetsOf(
  tx: Queries,
  sight: Sight,
  workIds: readonly string[],
): ReadonlyMap<string, Target> {
  const managed = managedPullsOf(tx, workIds);
  return new Map(
    workIds.flatMap((workId) => {
      const own = managed.get(workId) ?? [];
      const isPull = workId.startsWith("pull:");
      const pullId = isPull ? workId : own.at(-1)?.pullId;
      const pull = pullId === undefined ? undefined : sourceItemOf(pullId);
      const prNumber = pull ? pullNumberOf(pull.item) : null;
      if (!pullId || !pull || prNumber === null) return [];
      const boundary = ofRepository(pull.partition);
      const [repositoryId] = boundary;
      if (
        !repositoryId ||
        !sight.seesPartition(pull.partition) ||
        sight.of(boundary) !== "visible"
      )
        return [];
      const behind = isPull ? own.map((opened) => opened.workId) : [pullId];
      return [
        [
          workId,
          {
            pull,
            repositoryId,
            prNumber,
            workIds: [...new Set([workId, ...behind])],
          },
        ] as const,
      ];
    }),
  );
}

/** The reads of each pull that began a round or saw it closed. The others add
 * nothing to a row, and a busy pull has hundreds. */
function stepsOf(tx: Queries, pulls: readonly SourceItemRef[]) {
  const rows = tx.all<{
    p: string;
    binding: string;
    observed_ms: bigint;
    head: string;
    state: string | null;
    closed_ms: bigint | number | null;
  }>(
    sql`SELECT p,binding,observed_ms,head,state,closed_ms FROM (
        SELECT p,binding,observed_ms,revision,event_id,head,state,closed_ms,
          LAG(head) OVER (PARTITION BY p,binding ORDER BY observed_ms,revision,event_id) AS earlier
        FROM (SELECT o.p,o.binding,o.observed_ms,o.revision,o.event_id,
            json_extract(o.details,'$.observation.headSha') AS head,
            json_extract(o.details,'$.observation.state') AS state,
            json_extract(o.details,'$.observation.closedAtMs') AS closed_ms
          FROM ${eachPull(pulls)} CROSS JOIN observation AS o ON o.p=k.p AND o.binding=k.item
          WHERE +o.source='forge' AND json_extract(o.details,'$.trust')='trusted')
        WHERE length(head)=40 AND head NOT GLOB '*[^0-9a-f]*')
      WHERE head IS NOT earlier OR state IN ('closed','merged')
      ORDER BY observed_ms,revision,event_id`,
  );
  return grouped(
    rows.map((row) => {
      const observedAtMs = Number(row.observed_ms);
      const step: ForgeStep = {
        headSha: row.head,
        observedAtMs,
        // A row says nothing of conflicts.
        mergeable: "unknown",
        closedAtMs: closedTimeOf(
          {
            state: row.state,
            closedAtMs:
              row.closed_ms === null ? undefined : Number(row.closed_ms),
          },
          observedAtMs,
        ),
      };
      return { key: itemKey(row.p, row.binding), step };
    }),
    ({ key }) => key,
  );
}

const readReviews = (tx: Queries, pulls: readonly SourceItemRef[]) =>
  grouped(
    readEvidence(
      tx,
      sql`(o.p,o.binding) IN ${pairsOf(pulls)}
        AND +o.source IN ('forge-review-page','forge-thread','forge-finding','forge-landed')
        AND (+o.source='forge-thread' OR ${newestSql})
        ORDER BY o.observed_ms,o.revision,o.event_id`,
    ),
    ({ partition, binding }) => itemKey(partition, binding),
  );

/** When each pull was first read. What it said of approval then is kept longer
 * than the read. */
const firstReads = (tx: Queries, pulls: readonly SourceItemRef[]) =>
  new Map(
    tx
      .all<{ p: string; binding: string; first_ms: bigint }>(
        sql`SELECT e.p,e.binding,MIN(e.occurred_ms) AS first_ms
          FROM ${eachPull(pulls)} CROSS JOIN event_record AS e
            ON e.p=k.p AND e.family='approval' AND e.binding=k.item GROUP BY e.p,e.binding`,
      )
      .map((row) => [itemKey(row.p, row.binding), Number(row.first_ms)]),
  );

/** When the newest read of each pull failed, for those where it did. */
const failedReads = (tx: Queries, pulls: readonly SourceItemRef[]) =>
  new Map(
    tx
      .all<{ p: string; entity: string; occurred_ms: bigint }>(
        sql`SELECT e.p,e.entity,e.occurred_ms FROM event_record AS e
          WHERE (e.p,e.entity) IN ${pairsOf(pulls)} AND ${openGap("e")}`,
      )
      .map((row) => [itemKey(row.p, row.entity), Number(row.occurred_ms)]),
  );

/** The work that rests partly on hidden repositories, and when runs did. */
function hiddenWork(tx: Queries, sight: Sight, workIds: readonly string[]) {
  const inputs = workBoundaries(tx, workIds);
  const times = tx
    .all<{
      work_id: string;
      source: string;
      event_id: string;
      boundary: string | null;
      at_ms: bigint;
    }>(
      sql`SELECT o.work_id,o.source,o.event_id,o.boundary,${countedSql} AS at_ms FROM observation AS o
        WHERE o.p='work' AND o.work_id IN (SELECT value FROM json_each(${JSON.stringify(workIds)}))
          AND ${newestSql}`,
    )
    .filter(
      ({ work_id, source, event_id, boundary }) =>
        kindOf(source, event_id) !== undefined &&
        (sight.of(inputs.get(work_id) ?? []) !== "visible" ||
          sight.of(storedBoundaryOr(boundary, inputs.get(work_id))) !==
            "visible"),
    )
    .map(({ work_id, at_ms }) => ({ workId: work_id, atMs: Number(at_ms) }));
  const byWork = grouped(times, ({ workId }) => workId);
  return ({ pull, workIds }: Target) => {
    const mixed = workIds.some(
      (id) => sight.of(inputs.get(id) ?? []) === "mixed",
    );
    const hidden = [
      ...new Set(
        workIds.flatMap((id) => (byWork.get(id) ?? []).map(({ atMs }) => atMs)),
      ),
    ].sort((a, b) => a - b);
    return {
      visibility: digestOf([pull, mixed, hidden]),
      isHidden: (span: RoundSpan) =>
        mixed || hidden.some((atMs) => inSpan(atMs, span)),
    };
  };
}

function visibleTargets(
  tx: Queries,
  reader: MeasurementReader,
  workIds: readonly string[],
  nowMs: number,
) {
  const sight = sightOf(tx, reader, nowMs);
  if ("ok" in sight || workIds.length === 0) return [];
  const targets = targetsOf(tx, sight, workIds);
  if (targets.size === 0) return [];
  const hidden = hiddenWork(tx, sight, [
    ...new Set([...targets.values()].flatMap((target) => target.workIds)),
  ]);
  return [...targets].map(([workId, target]) => ({
    workId,
    ...target,
    ...hidden(target),
  }));
}

/** Recheck what may be shown without reading or projecting the review evidence. */
export function rowRoundsVisibility(
  tx: Queries,
  reader: MeasurementReader,
  workIds: readonly string[],
  nowMs: number,
): ReadonlyMap<string, string> {
  return new Map(
    visibleTargets(tx, reader, workIds, nowMs).map(({ workId, visibility }) => [
      workId,
      visibility,
    ]),
  );
}

function totalOf(counts: readonly RowCount[]): RowCount {
  for (const state of ["withheld", "withdrawn"] as const)
    if (counts.includes(state)) return state;
  const measured = counts.filter((count) => typeof count === "number");
  return measured.length > 0
    ? measured.reduce((sum, count) => sum + count, 0)
    : "absent";
}

interface PullReads {
  readonly steps: readonly ForgeStep[];
  readonly reviews: readonly Evidence[];
  readonly firstReadMs: number | undefined;
  readonly failedReadMs: number | undefined;
  /** Why a round says nothing, if it does not. */
  readonly hiddenAs: (span: RoundSpan) => "withdrawn" | "withheld" | undefined;
}

/** What the reviews left of each round. */
function countsOf(
  spans: readonly RoundSpan[],
  { reviews, failedReadMs, hiddenAs }: PullReads,
): readonly {
  readonly comments: RowCount;
  readonly threads: RowCount;
  readonly open: RowCount;
}[] {
  const of = (source: string) => reviews.filter((row) => row.source === source);
  const pages = pagesUntil(
    reviewPagesOf(of("forge-review-page")),
    failedReadMs,
    spans,
  );
  const threads = threadsOf(of("forge-thread"));
  const commentsOf = commentsByRound(threads, spans);
  const current = currentlyOpenComments(pages, threads);
  const findings = findingTimesOf(of("forge-finding"));
  const said = (measure: ReturnType<typeof reviewMeasures>["newComments"]) =>
    measure.kind === "measured" ? measure.count : "absent";
  return spans.map((span) => {
    const state = hiddenAs(span);
    if (state) return { comments: state, threads: state, open: state };
    const read = reviewMeasures(
      span,
      pages,
      threads,
      commentsOf(span),
      findings,
      current,
    );
    return {
      comments: said(read.newComments),
      threads: said(read.openThreads),
      open: said(read.openComments),
    };
  });
}

/** The rounds of one pull request, or none where no read of it is kept. */
function seriesOf(
  reads: PullReads,
  evidenceMs: number,
): Omit<RowRounds, "repositoryId" | "prNumber" | "visibility"> | undefined {
  const landed = reads.reviews.filter((row) => row.source === "forge-landed");
  const spans = spansOf([...reads.steps], pullEndOf(landed));
  const [oldest] = spans;
  if (!oldest) return undefined;
  const rounds = countsOf(spans, reads);
  const counts = rounds.map(({ comments }) => comments);
  const isTrimmed =
    (reads.firstReadMs ?? Number.POSITIVE_INFINITY) <
    Math.min(oldest.startedAtMs, evidenceMs);
  const comments = totalOf(counts);
  const isPartial =
    typeof comments === "number" && (isTrimmed || counts.includes("absent"));
  const last = rounds.findLastIndex((round) => round.threads !== "absent");
  return {
    count: rounds.length,
    ...(isTrimmed ? { keptFromMs: oldest.startedAtMs } : {}),
    newComments: counts.slice(-MAX_ROW_ROUNDS),
    openComments: rounds.slice(-MAX_ROW_ROUNDS).map(({ open }) => open),
    comments,
    ...(isPartial ? { isPartial } : {}),
    openThreads: rounds[last]?.threads ?? "absent",
    ...(last >= 0 && last < rounds.length - 1
      ? { openThreadsRound: last + 1 }
      : {}),
  };
}

/** The review rounds of each of these rows that has a pull request the reader
 * may see. A row without one, or without a read of it, is left out, and a
 * reader without a current grant gets none. */
export function readRowRounds(
  tx: Queries,
  reader: MeasurementReader,
  workIds: readonly string[],
  nowMs: number,
): ReadonlyMap<string, RowRounds> {
  const found = new Map<string, RowRounds>();
  const targets = visibleTargets(tx, reader, workIds, nowMs);
  const pulls = targets.map(({ pull }) => pull);
  if (pulls.length === 0) return found;
  const steps = stepsOf(tx, pulls);
  const reviews = readReviews(tx, pulls);
  const read = firstReads(tx, pulls);
  const failed = failedReads(tx, pulls);
  const purgedAt = purgeReader(tx);
  const { evidenceMs } = horizons(nowMs);

  for (const {
    workId,
    pull,
    repositoryId,
    prNumber,
    visibility,
    isHidden,
  } of targets) {
    const key = itemKey(pull.partition, pull.item);
    const boundary = ofRepository(pull.partition);
    const series = seriesOf(
      {
        steps: (steps.get(key) ?? []).map(({ step }) => step),
        reviews: reviews.get(key) ?? [],
        firstReadMs: read.get(key),
        failedReadMs: failed.get(key),
        hiddenAs(span) {
          if (purgedAt(boundary, span.startedAtMs) !== undefined)
            return "withdrawn";
          return isHidden(span) ? "withheld" : undefined;
        },
      },
      evidenceMs,
    );
    if (series)
      found.set(workId, { repositoryId, prNumber, visibility, ...series });
  }
  return found;
}
