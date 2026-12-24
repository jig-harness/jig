// Scope: derive per-round review history for one pull request from stored
// forge, review-page, thread, finding, CI, and work-scope evidence under the
// viewer's current grant. Never guesses zero for unread rounds; withholds any
// round resting on work outside the viewer's grant at once.
import {
  MAX_WORK_ROUNDS,
  type RoundMeasuredCount,
  type WorkRound,
} from "@jig/protocol/work-rounds";
import { sql } from "drizzle-orm/sql";
import { type Queries, refuse } from "../connection.ts";
import { managedPulls } from "../publication.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { SourceItemRef } from "../source-model.ts";
import { latestGap } from "../source-reads.ts";
import { sourceItemOf, workIdOf } from "../work-id.ts";
import {
  type Boundary,
  boundaryReader,
  type MeasurementReader,
  ofRepository,
  type Sight,
  sightOf,
  workBoundary,
} from "./boundary.ts";
import { purgeOf } from "./erased.ts";
import {
  countedAt,
  type Evidence,
  fields,
  newestSql,
  readEvidence,
} from "./model.ts";
import { horizons } from "./periods.ts";
import { isDisputed } from "./samples.ts";

const SHA40 = /^[0-9a-f]{40}$/;
// Every read below names the source with a plus, which keeps SQLite on the index
// of the item: a search by source reads the reports of every pull.
const ABSENT: RoundMeasuredCount = { kind: "absent" };
const WITHHELD: RoundMeasuredCount = { kind: "withheld" };

export interface RoundSpan {
  readonly round: number;
  readonly headSha: string;
  readonly startedAtMs: number;
  endedAtMs: number | null;
  readonly mergeableStates: Set<string>;
}

export interface ReviewPageFact {
  readonly headSha: string | null;
  readonly observedAtMs: number;
  readonly complete: boolean;
  readonly threadIds: ReadonlySet<string> | null;
}

interface ObservedComment {
  readonly sourceId?: string;
  readonly author: string;
  readonly createdAtMs: number;
  /** The head it was written on. Null when GitHub names none, and left out by
   * a source that does not say. */
  readonly headSha?: string | null;
}

interface ThreadComment extends ObservedComment {
  readonly id: string;
  readonly identityUnsure?: true;
}

export interface ThreadFact {
  readonly threadId: string;
  readonly resolved: boolean;
  readonly observedAtMs: number;
  readonly comments: readonly ThreadComment[];
}

interface WorkRoundsAnswer {
  readonly ok: true;
  readonly workId: string;
  readonly prNumber: number | null;
  readonly covers: readonly string[];
  readonly totalRounds: number;
  readonly truncated: boolean;
  readonly keptFromMs: number | null;
  readonly rounds: readonly WorkRound[];
}

export function pullNumberOf(item: string): number | null {
  const parsed = parseStoredJson(item);
  return Array.isArray(parsed) &&
    parsed[0] === "pull" &&
    typeof parsed[1] === "number" &&
    Number.isSafeInteger(parsed[1]) &&
    parsed[1] >= 1
    ? parsed[1]
    : null;
}

function resolvePullTarget(
  tx: Queries,
  workId: string,
): {
  readonly pullRef: SourceItemRef | null;
  readonly prNumber: number | null;
  readonly workIds: readonly string[];
  readonly fallbackBoundary: Boundary;
} | null {
  const ref = sourceItemOf(workId);
  if (!ref) return null;
  if (workId.startsWith("pull:")) {
    const prNumber = pullNumberOf(ref.item);
    const opened = managedPulls(tx, ref).map(({ workId: id }) => id);
    return {
      pullRef: ref,
      prNumber,
      workIds: [...new Set([workId, ...opened])],
      fallbackBoundary: ofRepository(ref.partition),
    };
  }
  if (workId.startsWith("issue:")) {
    const opened = managedPulls(tx, ref);
    const last = opened.at(-1);
    const pullRef = last ? (sourceItemOf(last.pullId) ?? null) : null;
    const prNumber = pullRef ? pullNumberOf(pullRef.item) : null;
    const pullId = pullRef ? workIdOf(pullRef) : undefined;
    return {
      pullRef,
      prNumber,
      workIds: [...new Set([workId, ...(pullId ? [pullId] : [])])],
      fallbackBoundary: pullRef
        ? ofRepository(pullRef.partition)
        : workBoundary(tx, workId),
    };
  }
  return null;
}

const readPullEndMs = (tx: Queries, { partition, item }: SourceItemRef) =>
  pullEndOf(
    readEvidence(
      tx,
      sql`o.p=${partition} AND +o.source='forge-landed' AND o.binding=${item} AND ${newestSql}`,
    ),
  );

/** When the pull merged, by its landed facts. */
export function pullEndOf(landed: readonly Evidence[]): number | null {
  const times = landed
    .filter((row) => !isDisputed(row) && row.occurredAtMs !== null)
    .map((row) => row.occurredAtMs as number);
  return times.length > 0 ? Math.min(...times) : null;
}

export interface ForgeStep {
  readonly headSha: string;
  readonly observedAtMs: number;
  readonly mergeable: string;
  readonly closedAtMs: number | null;
}

export function closedTimeOf(
  obs: Readonly<Record<string, unknown>>,
  observedAtMs: number,
): number | null {
  const { state, closedAtMs } = obs;
  if (state !== "closed" && state !== "merged") return null;
  return typeof closedAtMs === "number" ? closedAtMs : observedAtMs;
}

function parseForgeStep(row: {
  readonly details: Readonly<Record<string, unknown>>;
  readonly observedAtMs: number;
}): ForgeStep | null {
  if (row.details.trust !== "trusted") return null;
  const obs = fields(row.details.observation);
  if (!obs || typeof obs.headSha !== "string" || !SHA40.test(obs.headSha))
    return null;
  const mergeable =
    typeof obs.mergeableState === "string" ? obs.mergeableState : "unknown";
  return {
    headSha: obs.headSha,
    observedAtMs: row.observedAtMs,
    mergeable,
    closedAtMs: closedTimeOf(obs, row.observedAtMs),
  };
}

function appendStep(spans: RoundSpan[], step: ForgeStep): void {
  const last = spans.at(-1);
  if (last && last.headSha === step.headSha) {
    if (step.mergeable !== "unknown") last.mergeableStates.add(step.mergeable);
    return;
  }
  if (last) last.endedAtMs = step.observedAtMs;
  spans.push({
    round: spans.length + 1,
    headSha: step.headSha,
    startedAtMs: step.observedAtMs,
    endedAtMs: null,
    mergeableStates: new Set(
      step.mergeable === "unknown" ? [] : [step.mergeable],
    ),
  });
}

/** Reads are kept for a time, but the approval state that each stated stays. One
 * from before the first kept read shows that rounds before it are gone. */
function hasEarlierRead(
  tx: Queries,
  { partition, item }: SourceItemRef,
  beforeMs: number,
): boolean {
  return (
    tx.all(
      sql`SELECT 1 FROM event_record WHERE p=${partition} AND family='approval'
        AND binding=${item} AND occurred_ms<${beforeMs} LIMIT 1`,
    ).length > 0
  );
}

function buildSpans(
  tx: Queries,
  ref: SourceItemRef,
  nowMs: number,
): {
  readonly spans: readonly RoundSpan[];
  readonly keptFromMs: number | null;
} {
  const rows = readEvidence(
    tx,
    sql`o.p=${ref.partition} AND +o.source='forge' AND o.binding=${ref.item}
      ORDER BY o.observed_ms ASC, o.revision ASC, o.event_id ASC`,
  );
  const spans = spansOf(
    rows.map(parseForgeStep).filter((step) => step !== null),
    readPullEndMs(tx, ref),
  );
  const from = spans[0]?.startedAtMs;
  const isTrimmed =
    from !== undefined &&
    hasEarlierRead(tx, ref, Math.min(from, horizons(nowMs).evidenceMs));
  return { spans, keptFromMs: isTrimmed ? from : null };
}

/** The rounds that a pull's reads show, oldest read first. */
export function spansOf(
  steps: readonly ForgeStep[],
  landedAtMs: number | null,
): readonly RoundSpan[] {
  const spans: RoundSpan[] = [];
  let closedAtMs: number | null = null;
  for (const step of steps) {
    if (step.closedAtMs !== null)
      closedAtMs =
        closedAtMs === null
          ? step.closedAtMs
          : Math.min(closedAtMs, step.closedAtMs);
    appendStep(spans, step);
  }
  const finalEnd = landedAtMs ?? closedAtMs;
  const last = spans.at(-1);
  if (last && finalEnd !== null)
    last.endedAtMs = Math.max(finalEnd, last.startedAtMs);
  return spans;
}

const readReviewPages = (tx: Queries, ref: SourceItemRef) =>
  reviewPagesOf(
    readEvidence(
      tx,
      sql`o.p=${ref.partition} AND +o.source='forge-review-page' AND o.binding=${ref.item} AND ${newestSql}
        ORDER BY o.observed_ms ASC, o.event_id ASC`,
    ),
  );

export const reviewPagesOf = (
  rows: readonly Evidence[],
): readonly ReviewPageFact[] =>
  rows.map((row) => {
    const page = fields(row.details.page);
    const ids = Array.isArray(page?.threadIds)
      ? new Set(
          page.threadIds.filter((x): x is string => typeof x === "string"),
        )
      : null;
    return {
      headSha: typeof page?.headSha === "string" ? page.headSha : null,
      observedAtMs: row.observedAtMs,
      complete: row.coverage === "complete",
      threadIds: ids,
    };
  });

/** A failed read says nothing of the review, so what an earlier one showed is
 * not known to hold for the round that still runs. `gapAtMs` is when the newest
 * read failed, if it did. */
export const pagesUntil = (
  pages: readonly ReviewPageFact[],
  gapAtMs: number | undefined,
  spans: readonly RoundSpan[],
): readonly ReviewPageFact[] =>
  gapAtMs === undefined || spans.at(-1)?.endedAtMs !== null
    ? pages
    : [
        ...pages,
        {
          headSha: null,
          observedAtMs: gapAtMs,
          complete: false,
          threadIds: null,
        },
      ];

function readGapMs(tx: Queries, { partition, item }: SourceItemRef) {
  const gap = latestGap(tx, { partition, target: item });
  return gap?.open ? gap.observedAtMs : undefined;
}

const readThreads = (tx: Queries, ref: SourceItemRef) =>
  threadsOf(
    readEvidence(
      tx,
      sql`o.p=${ref.partition} AND +o.source='forge-thread' AND o.binding=${ref.item}
        ORDER BY o.observed_ms ASC, o.revision ASC, o.event_id ASC`,
    ),
  );

export const threadsOf = (rows: readonly Evidence[]): readonly ThreadFact[] =>
  nameThreadComments(
    rows
      .filter((row) => !isDisputed(row))
      .map((row) => {
        const thread = fields(row.details.thread);
        const rawComments = Array.isArray(thread?.comments)
          ? thread.comments
          : [];
        const comments = rawComments.flatMap((value): ObservedComment[] => {
          const { commentId, author, createdAtMs, headSha } =
            fields(value) ?? {};
          if (typeof createdAtMs !== "number") return [];
          const by = String(author);
          const isKnown = headSha === null || typeof headSha === "string";
          return [
            {
              ...(typeof commentId === "string" ? { sourceId: commentId } : {}),
              author: by,
              createdAtMs,
              ...(isKnown ? { headSha } : {}),
            },
          ];
        });
        return {
          threadId:
            typeof thread?.threadId === "string"
              ? thread.threadId
              : row.eventId,
          resolved: thread?.resolved === true,
          observedAtMs: row.observedAtMs,
          comments,
        };
      }),
  );

type ThreadObservation = Omit<ThreadFact, "comments"> & {
  readonly comments: readonly ObservedComment[];
};

const aliasOf = (threadId: string, { author, createdAtMs }: ObservedComment) =>
  canonicalJson([threadId, author, createdAtMs]);

/** Older review pages identify comments by author and time. Use a provider ID
 * when a trusted read can name that older comment unambiguously. */
function nameThreadComments(
  threads: readonly ThreadObservation[],
): readonly ThreadFact[] {
  const aliases = new Map<string, ObservedComment | null>();
  for (const { threadId, comments } of threads)
    for (const comment of comments) {
      if (!comment.sourceId) continue;
      const key = aliasOf(threadId, comment);
      const known = aliases.get(key);
      aliases.set(
        key,
        known === undefined || known?.sourceId === comment.sourceId
          ? comment
          : null,
      );
    }
  return threads.map((thread) => ({
    ...thread,
    comments: thread.comments.map((comment) => {
      if (comment.sourceId) return { ...comment, id: comment.sourceId };
      const key = aliasOf(thread.threadId, comment);
      const alias = aliases.get(key);
      return {
        ...comment,
        id: alias?.sourceId ?? key,
        ...(alias?.headSha ? { headSha: alias.headSha } : {}),
        ...(alias === null ? { identityUnsure: true } : {}),
      };
    }),
  }));
}

const readFindingTimes = (tx: Queries, ref: SourceItemRef) =>
  findingTimesOf(
    readEvidence(
      tx,
      sql`o.p=${ref.partition} AND +o.source='forge-finding' AND o.binding=${ref.item} AND ${newestSql}`,
    ),
  );

export const findingTimesOf = (rows: readonly Evidence[]): readonly number[] =>
  rows
    .filter((row) => !isDisputed(row))
    .map((row) => row.occurredAtMs ?? row.observedAtMs);

function failedChecksForSha(
  tx: Queries,
  partition: string,
  sha: string,
): number | undefined {
  const binding = canonicalJson(["commit", sha]);
  const rows = readEvidence(
    tx,
    sql`o.p=${partition} AND +o.source='ci' AND o.binding=${binding}
      ORDER BY o.observed_ms ASC, o.revision ASC, o.event_id ASC`,
  );
  if (rows.length === 0) return undefined;
  const checks = new Map<string, string>();
  for (const row of rows) {
    const obs = fields(row.details.observation);
    const name = typeof obs?.checkName === "string" ? obs.checkName : undefined;
    const status = typeof obs?.status === "string" ? obs.status : undefined;
    if (name && status) checks.set(name, status);
  }
  const statuses = [...checks.values()];
  const failed = statuses.filter((status) => status === "failed").length;
  if (failed > 0) return failed;
  const complete = rows.some((row) => row.coverage === "complete");
  const allTerminal =
    statuses.length > 0 &&
    statuses.every((status) => status === "passed" || status === "failed");
  return complete && allTerminal ? 0 : undefined;
}

function readCheckFailures(
  tx: Queries,
  partition: string,
  shas: readonly string[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const sha of new Set(shas)) {
    const failed = failedChecksForSha(tx, partition, sha);
    if (failed !== undefined) counts.set(sha, failed);
  }
  return counts;
}

export function inSpan(atMs: number, span: RoundSpan): boolean {
  return (
    atMs >= span.startedAtMs &&
    (span.endedAtMs === null || atMs < span.endedAtMs)
  );
}

function hiddenRunTimes(
  tx: Queries,
  sight: Sight,
  workIds: readonly string[],
): { readonly allHidden: boolean; readonly times: readonly number[] } {
  const boundaries = boundaryReader(tx);
  const times: number[] = [];
  let allHidden = false;
  for (const wid of workIds) {
    const wb = boundaries.qualifiedInputs(wid);
    const inputSight = sight.of(wb);
    if (inputSight === "mixed") allHidden = true;
    const runs = readEvidence(
      tx,
      sql`o.p='work' AND o.work_id=${wid} AND ${newestSql}`,
    );
    for (const run of runs)
      if (
        inputSight !== "visible" ||
        sight.of(boundaries.of(run)) !== "visible"
      )
        times.push(countedAt(run));
  }
  return { allHidden, times };
}

function coveringReviewPage(
  pages: readonly ReviewPageFact[],
  span: RoundSpan,
): ReviewPageFact | undefined {
  // The last read of a round decides. One that missed a part leaves the round
  // unread, because an earlier whole one says nothing of what came after it.
  let matched: ReviewPageFact | undefined;
  for (const page of pages) {
    if (page.headSha !== null && page.headSha !== span.headSha) continue;
    const within =
      page.observedAtMs >= span.startedAtMs &&
      (span.endedAtMs === null || page.observedAtMs <= span.endedAtMs);
    if (within) matched = page;
  }
  return matched?.complete ? matched : undefined;
}

function latestThreadsInSpan(
  threads: readonly ThreadFact[],
  span: RoundSpan,
  { threadIds: memberIds, observedAtMs }: ReviewPageFact,
): readonly ThreadFact[] {
  const latest = new Map<string, ThreadFact>();
  for (const thread of threads) {
    // The read that ends a round already shows what the next commit changed.
    if (
      span.endedAtMs === null ||
      thread.observedAtMs < span.endedAtMs ||
      thread.observedAtMs <= observedAtMs
    )
      latest.set(thread.threadId, thread);
  }
  const all = [...latest.values()];
  return memberIds ? all.filter((t) => memberIds.has(t.threadId)) : all;
}

/** The reads made once a round was over. */
const pagesAfter = (
  pages: readonly ReviewPageFact[],
  { endedAtMs }: RoundSpan,
) =>
  endedAtMs === null
    ? []
    : pages.filter(({ observedAtMs }) => observedAtMs >= endedAtMs);

/** The round that a comment was written in, by the head that its review names.
 * Where that leaves it open, the rounds that may miss it. */
function placeOf(
  { headSha, createdAtMs, identityUnsure }: ThreadComment,
  spans: readonly RoundSpan[],
): { readonly round?: RoundSpan; readonly unsure: readonly RoundSpan[] } {
  const during = spans.filter((span) => inSpan(createdAtMs, span));
  const on =
    headSha === undefined
      ? during
      : spans.filter((span) => span.headSha === headSha);
  // A head that was forced back has several rounds.
  const round = on.length === 1 ? on[0] : on.find((at) => during.includes(at));
  if (round)
    return identityUnsure ? { unsure: [round] } : { round, unsure: [] };
  return { unsure: on.length > 0 ? on : during };
}

export interface RoundComments {
  /** Each comment once, by its thread and its own name. */
  readonly found: ReadonlySet<string>;
  /** A comment that no round can be named for may belong here. */
  readonly isUnsure: boolean;
}

/** The new comments of each round that any read showed, also those that are
 * gone since. A reply by somebody other than who opened the thread is an answer
 * and no new comment. */
export function commentsByRound(
  threads: readonly ThreadFact[],
  spans: readonly RoundSpan[],
): (span: RoundSpan) => RoundComments {
  const openers = new Map<string, string | undefined>();
  const found = new Map(spans.map((span) => [span, new Set<string>()]));
  const unsure = new Set<RoundSpan>();
  for (const { threadId, comments } of threads) {
    if (!openers.has(threadId)) openers.set(threadId, comments[0]?.author);
    for (const comment of comments) {
      if (comment.author !== openers.get(threadId)) continue;
      const place = placeOf(comment, spans);
      if (place.round)
        found.get(place.round)?.add(canonicalJson([threadId, comment.id]));
      for (const span of place.unsure) unsure.add(span);
    }
  }
  return (span) => ({
    found: found.get(span) ?? new Set(),
    isUnsure: unsure.has(span),
  });
}

/** The comments the latest whole read still shows in open threads. */
export function currentlyOpenComments(
  pages: readonly ReviewPageFact[],
  threads: readonly ThreadFact[],
): ReadonlySet<string> | undefined {
  const page = pages.at(-1);
  if (!page?.complete || !page.threadIds) return undefined;
  const latest = new Map(threads.map((thread) => [thread.threadId, thread]));
  const comments = new Set<string>();
  for (const id of page.threadIds) {
    const thread = latest.get(id);
    if (!thread || thread.observedAtMs > page.observedAtMs) return undefined;
    if (thread.resolved) continue;
    for (const comment of thread.comments) {
      if (comment.identityUnsure) return undefined;
      comments.add(canonicalJson([id, comment.id]));
    }
  }
  return comments;
}

export function reviewMeasures(
  span: RoundSpan,
  pages: readonly ReviewPageFact[],
  threads: readonly ThreadFact[],
  { found, isUnsure }: RoundComments,
  findingTimes: readonly number[],
  current: ReadonlySet<string> | undefined,
): {
  readonly newComments: RoundMeasuredCount;
  readonly openThreads: RoundMeasuredCount;
  readonly openComments: RoundMeasuredCount;
  readonly readLater?: true;
} {
  const page = coveringReviewPage(pages, span);
  const later = pagesAfter(pages, span);
  const isReadLater = later.some(({ complete }) => complete);
  // Comments can arrive between the last read of a round and its end. A later
  // read shows them, and one that missed a part leaves the round open to doubt.
  if (!isReadLater && (!page || later.length > 0))
    return {
      newComments: ABSENT,
      openThreads: ABSENT,
      openComments: ABSENT,
    };
  const active = page ? latestThreadsInSpan(threads, span, page) : [];
  const findingCount = findingTimes.filter((ms) => inSpan(ms, span)).length;
  return {
    newComments: isUnsure
      ? ABSENT
      : { kind: "measured", count: found.size + findingCount },
    openComments:
      current && !isUnsure
        ? { kind: "measured", count: found.intersection(current).size }
        : ABSENT,
    // Nothing says later when a thread was resolved.
    openThreads: page
      ? { kind: "measured", count: active.filter((t) => !t.resolved).length }
      : ABSENT,
    ...(page ? {} : { readLater: true }),
  };
}

function toWorkRound(
  tx: Queries,
  repoBoundary: Boundary,
  span: RoundSpan,
  hidden: { readonly allHidden: boolean; readonly times: readonly number[] },
  pages: readonly ReviewPageFact[],
  threads: readonly ThreadFact[],
  comments: RoundComments,
  findingTimes: readonly number[],
  current: ReadonlySet<string> | undefined,
  checkFailures: ReadonlyMap<string, number>,
): WorkRound {
  const purged = purgeOf(tx, repoBoundary, span.startedAtMs);
  if (purged !== undefined) {
    const withdrawn: RoundMeasuredCount = { kind: "withdrawn", atMs: purged };
    return {
      round: span.round,
      headSha: span.headSha,
      startedAtMs: span.startedAtMs,
      endedAtMs: span.endedAtMs,
      newComments: withdrawn,
      openThreads: withdrawn,
      openComments: withdrawn,
      failures: withdrawn,
      conflicts: withdrawn,
    };
  }
  if (hidden.allHidden || hidden.times.some((t) => inSpan(t, span))) {
    return {
      round: span.round,
      headSha: span.headSha,
      startedAtMs: span.startedAtMs,
      endedAtMs: span.endedAtMs,
      newComments: WITHHELD,
      openThreads: WITHHELD,
      openComments: WITHHELD,
      failures: WITHHELD,
      conflicts: WITHHELD,
    };
  }
  const { newComments, openThreads, openComments, readLater } = reviewMeasures(
    span,
    pages,
    threads,
    comments,
    findingTimes,
    current,
  );
  const failed = checkFailures.get(span.headSha);
  const failures: RoundMeasuredCount =
    failed === undefined ? ABSENT : { kind: "measured", count: failed };
  const conflicts: RoundMeasuredCount =
    span.mergeableStates.size === 0
      ? ABSENT
      : { kind: "measured", count: span.mergeableStates.has("dirty") ? 1 : 0 };
  return {
    round: span.round,
    headSha: span.headSha,
    startedAtMs: span.startedAtMs,
    endedAtMs: span.endedAtMs,
    newComments,
    openThreads,
    openComments,
    failures,
    conflicts,
    ...(readLater ? { readLater } : {}),
  };
}

/** Read one pull request's review rounds under the viewer's current grant. */
export function readWorkRounds(
  tx: Queries,
  reader: MeasurementReader,
  workId: string,
  nowMs: number,
) {
  const sight = sightOf(tx, reader, nowMs);
  if ("ok" in sight) return sight;
  const resolved = resolvePullTarget(tx, workId);
  if (!resolved) return refuse("not-found");
  const { pullRef, prNumber, workIds, fallbackBoundary } = resolved;
  if (fallbackBoundary.length > 0 && sight.of(fallbackBoundary) === "hidden")
    return refuse("outside-scope");
  if (!pullRef) {
    const empty: WorkRoundsAnswer = {
      ok: true,
      workId,
      prNumber: null,
      covers: sight.covers,
      totalRounds: 0,
      truncated: false,
      keptFromMs: null,
      rounds: [],
    };
    return empty;
  }
  const repoBoundary = ofRepository(pullRef.partition);
  if (
    !sight.seesPartition(pullRef.partition) ||
    sight.of(repoBoundary) !== "visible"
  )
    return refuse("outside-scope");
  const { spans: allSpans, keptFromMs } = buildSpans(tx, pullRef, nowMs);
  const totalRounds = allSpans.length;
  const truncated = totalRounds > MAX_WORK_ROUNDS;
  const spans = truncated ? allSpans.slice(-MAX_WORK_ROUNDS) : allSpans;
  const hidden = hiddenRunTimes(tx, sight, workIds);
  const pages = pagesUntil(
    readReviewPages(tx, pullRef),
    readGapMs(tx, pullRef),
    allSpans,
  );
  const threads = readThreads(tx, pullRef);
  const commentsOf = commentsByRound(threads, allSpans);
  const current = currentlyOpenComments(pages, threads);
  const findingTimes = readFindingTimes(tx, pullRef);
  const checkFailures = readCheckFailures(
    tx,
    pullRef.partition,
    spans.map((span) => span.headSha),
  );
  const answer: WorkRoundsAnswer = {
    ok: true,
    workId,
    prNumber,
    covers: sight.covers,
    totalRounds,
    truncated,
    keptFromMs,
    rounds: spans.map((span) =>
      toWorkRound(
        tx,
        repoBoundary,
        span,
        hidden,
        pages,
        threads,
        commentsOf(span),
        findingTimes,
        current,
        checkFailures,
      ),
    ),
  };
  return answer;
}
