// The full readiness read of a pull is separate from the lightweight
// mergeability poll. Its attempts stay in their own event, so a successful
// mergeability poll cannot end the wait for a readiness answer.
import { sql } from "drizzle-orm/sql";
import { latestWatermark } from "./source-fence.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import { first, type Queries } from "./connection.ts";
import { jsonOrNone } from "./records.ts";
import type { SourceItemRef, SourceTarget } from "./source-model.ts";

export const READINESS_ATTEMPT = "readiness-attempt";
/** How long unsuccessful full reads wait before they count as unanswered. */
const READINESS_UNANSWERED_MS = 600_000;

interface ReadinessAttempt {
  readonly watermark: number;
  readonly headSha?: string | null;
  /** When the current run of unsuccessful full reads started, or zero when
   * the last full read succeeded. */
  readonly since: number;
  /** When the last full readiness request actually left the Hub, or null when
   * none is known to have been sent. */
  readonly asked: number | null;
  /** When the next full read is due after one that brought no answer, or null
   * when nothing holds it. Absent when the last full read was answered. */
  readonly next?: number | null;
  /** When the current run of reads without an answer started. An answer that
   * lacks evidence ends it, but not `since`. */
  readonly unreadSince?: number;
}

const isPull = (target: string) => target.startsWith('["pull",');

function latestReadinessAttempt(
  db: Queries,
  { partition, target }: SourceTarget,
) {
  const event = latestEvent(db, partition, READINESS_ATTEMPT, target);
  return (
    event && {
      atMs: event.occurredAtMs,
      attempt: event.body as unknown as ReadinessAttempt,
    }
  );
}

function sameAttempt(
  prior: ReadinessAttempt | undefined,
  next: ReadinessAttempt,
) {
  return (
    prior?.watermark === next.watermark &&
    prior.headSha === next.headSha &&
    prior.since === next.since &&
    prior.asked === next.asked &&
    prior.next === next.next &&
    prior.unreadSince === next.unreadSince
  );
}

/** The run of reads without an answer that this attempt starts or goes on
 * with. An answer ends it. */
const unreadRun = (
  next: number | null | undefined,
  prior: ReadinessAttempt | undefined,
  beganAtMs: number,
): Pick<ReadinessAttempt, "next" | "unreadSince"> =>
  next === undefined
    ? {}
    : { next, unreadSince: prior?.unreadSince ?? beganAtMs };

/** Keep one full readiness read's outcome. A successful read clears the run of
 * failures; an unsuccessful one keeps its start. Only a request that left the
 * Hub updates `asked`, so a budget refusal before sending does not. */
export function noteReadinessAttempt(
  tx: Queries,
  { partition, target }: SourceTarget,
  change: {
    readonly atMs: number;
    readonly askedAtMs: number | null;
    readonly failed: boolean;
    /** Only for a read that brought no answer. */
    readonly nextAtMs?: number | null;
  },
): boolean {
  if (!isPull(target)) return false;
  const latest = latestReadinessAttempt(tx, { partition, target });
  const prior = latest?.attempt;
  const lastAtMs = latest?.atMs ?? 0;
  const overtaken = change.atMs < lastAtMs;
  const watermark = latestWatermark(tx, { partition, target });
  const { headSha, observedAt } = first<{
    headSha: string | null;
    observedAt: bigint;
  }>(
    tx,
    sql`SELECT head_sha AS headSha,COALESCE(approval_observed_ms,0) AS observedAt
      FROM source_item WHERE p=${partition} AND item=${target}`,
  ) ?? { headSha: null, observedAt: 0n };
  // An old request can fail after a trusted read has learned a new head.
  const began = Math.max(change.atMs, Number(observedAt));
  const sameHead = prior?.headSha === headSha ? prior : undefined;
  const since = change.failed ? sameHead?.since || (overtaken ? 0 : began) : 0;
  // A newer failed attempt can have been refused before sending. A delayed
  // answer may still teach us when the last request actually went out.
  const asked =
    change.askedAtMs === null
      ? (prior?.asked ?? null)
      : Math.max(change.askedAtMs, prior?.asked ?? 0);
  // The hold of an older request says nothing about the newest one.
  const next = overtaken ? prior?.next : change.nextAtMs;
  const body = {
    watermark,
    headSha,
    since,
    asked,
    ...unreadRun(next, sameHead, began),
  };
  if (sameAttempt(prior, body)) return false;
  appendEvent(tx, {
    partition,
    family: READINESS_ATTEMPT,
    entity: target,
    binding: target,
    occurredAtMs: Math.max(change.atMs, lastAtMs),
    body,
  });
  return true;
}

/** When the reads of a pull began to bring no answer after its last read, or
 * undefined when the last one was answered. An attempt of an earlier Hub
 * version does not say so. One later than that read was not answered, and
 * where its run began before the read, the read itself is the safe bound. */
export function unreadSince(
  db: Queries,
  { partition, item }: SourceItemRef,
  readAtMs: number,
): number | undefined {
  const latest = latestReadinessAttempt(db, { partition, target: item });
  if (!latest) return undefined;
  const { since, unreadSince: began } = latest.attempt;
  if (began !== undefined) return began;
  return since > 0 && latest.atMs > readAtMs
    ? Math.max(since, readAtMs)
    : undefined;
}

export function failedReadinessSince(
  db: Queries,
  { partition, item }: SourceItemRef,
  headSha: string,
): number | undefined {
  const attempt = latestReadinessAttempt(db, {
    partition,
    target: item,
  })?.attempt;
  return attempt?.headSha === headSha && attempt.since > 0
    ? attempt.since
    : undefined;
}

/** How long full reads have been unsuccessful, the last request actually sent
 * and when an unread pull is tried again, once the wait has reached ten
 * minutes. */
export function unansweredReadiness(
  db: Queries,
  { partition, target }: SourceTarget,
  nowMs: number,
): Pick<ReadinessAttempt, "since" | "asked" | "next"> | undefined {
  const attempt = latestReadinessAttempt(db, { partition, target })?.attempt;
  if (!attempt || attempt.since <= 0) return undefined;
  return nowMs - attempt.since >= READINESS_UNANSWERED_MS ? attempt : undefined;
}

/** Each open pull with the newest event of one family, as `i` and `e`. It goes
 * from the open pulls to one full key each. Starting at the events instead
 * reads every body that any pull ever had, on each decision. */
export const openPullsWithLatest = (family: string) =>
  sql`partition_head AS h
    CROSS JOIN source_item AS i ON i.p=h.p AND i.closed_ms IS NULL
      AND i.source_kind='pull'
    CROSS JOIN event_record AS e ON e.p=i.p AND e.family=${family} AND e.entity=i.item
      AND e.revision=(SELECT max(r.revision) FROM event_record AS r
        WHERE r.p=i.p AND r.family=${family} AND r.entity=i.item)`;

/** Open pulls whose current unanswered run crosses its deadline after this time. */
export function readinessDeadlinesAfter(fromMs: number, repairWaitMs?: number) {
  const waitMs = repairWaitMs ?? READINESS_UNANSWERED_MS;
  const body = jsonOrNone(sql`e.body`);
  const since = sql`json_extract(${body},'$.since')`;
  const head =
    repairWaitMs === undefined
      ? sql`1`
      : sql`i.head_sha=json_extract(${body},'$.headSha')`;
  return sql`
    SELECT i.p AS partition,i.item,${since}+${waitMs} AS at
    FROM ${openPullsWithLatest(READINESS_ATTEMPT)}
    WHERE h.p>='repo:' AND h.p<'repo;'
      AND i.source_state IS NOT 'closed' AND i.source_state IS NOT 'merged'
      AND ${since}>${Math.max(0, fromMs - waitMs)} AND ${head}
  `;
}
