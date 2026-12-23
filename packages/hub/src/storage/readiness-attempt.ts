// The full readiness read of a pull is separate from the lightweight
// mergeability poll. Its attempts stay in their own event, so a successful
// mergeability poll cannot end the wait for a readiness answer.
import { sql } from "drizzle-orm/sql";
import { latestWatermark } from "./source-fence.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import { first, type Queries } from "./connection.ts";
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
    prior.asked === next.asked
  );
}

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
  const since = change.failed
    ? (prior?.headSha === headSha ? prior.since : 0) || (overtaken ? 0 : began)
    : 0;
  // A newer failed attempt can have been refused before sending. A delayed
  // answer may still teach us when the last request actually went out.
  const asked =
    change.askedAtMs === null
      ? (prior?.asked ?? null)
      : Math.max(change.askedAtMs, prior?.asked ?? 0);
  const body = { watermark, headSha, since, asked };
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

/** How long full reads have been unsuccessful, and the last request actually
 * sent, once the wait has reached ten minutes. */
export function unansweredReadiness(
  db: Queries,
  { partition, target }: SourceTarget,
  nowMs: number,
): { readonly since: number; readonly asked: number | null } | undefined {
  const attempt = latestReadinessAttempt(db, { partition, target })?.attempt;
  if (!attempt || attempt.since <= 0) return undefined;
  return nowMs - attempt.since >= READINESS_UNANSWERED_MS
    ? { since: attempt.since, asked: attempt.asked }
    : undefined;
}

/** Open pulls whose current unanswered run crosses its deadline after this time. */
export function readinessDeadlinesAfter(fromMs: number, repairWaitMs?: number) {
  const waitMs = repairWaitMs ?? READINESS_UNANSWERED_MS;
  const since = sql`json_extract(e.body,'$.since')`;
  const head =
    repairWaitMs === undefined
      ? sql`1`
      : sql`i.head_sha=json_extract(e.body,'$.headSha')`;
  return sql`
    SELECT e.p AS partition,e.entity AS item,${since}+${waitMs} AS at
    FROM partition_head AS h
    CROSS JOIN event_record AS e ON e.p=h.p AND e.family=${READINESS_ATTEMPT}
    JOIN source_item AS i ON i.p=e.p AND i.item=e.entity
    WHERE h.p>='repo:' AND h.p<'repo;' AND i.source_kind='pull'
      AND i.source_state IS NOT 'closed' AND i.source_state IS NOT 'merged'
      AND ${since}>${Math.max(0, fromMs - waitMs)} AND ${head}
      AND NOT EXISTS (SELECT 1 FROM event_record AS newer
        WHERE newer.p=e.p AND newer.family=e.family AND newer.entity=e.entity
          AND newer.revision>e.revision)
  `;
}
