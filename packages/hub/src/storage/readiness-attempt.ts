// The full readiness read of a pull is separate from the lightweight
// mergeability poll. Its attempts stay in their own event, so a successful
// mergeability poll cannot end the wait for a readiness answer.
import { latestWatermark } from "./source-fence.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { Queries } from "./connection.ts";
import type { SourceTarget } from "./source-model.ts";

const READINESS_ATTEMPT = "readiness-attempt";
/** How long unsuccessful full reads wait before they count as unanswered. */
const READINESS_UNANSWERED_MS = 600_000;

interface ReadinessAttempt {
  readonly watermark: number;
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
): ReadinessAttempt | undefined {
  return latestEvent(db, partition, READINESS_ATTEMPT, target)?.body as
    | ReadinessAttempt
    | undefined;
}

/** Keep one full readiness read's outcome. A successful read clears the run of
 * failures; an unsuccessful one keeps its start. Only a request that left the
 * Hub updates `asked`, so a budget refusal before sending does not. */
export function noteReadinessAttempt(
  tx: Queries,
  { partition, target }: SourceTarget,
  change: {
    readonly atMs: number;
    readonly sent: boolean;
    readonly failed: boolean;
  },
): boolean {
  if (!isPull(target)) return false;
  const prior = latestReadinessAttempt(tx, { partition, target });
  const watermark = latestWatermark(tx, { partition, target });
  const since = change.failed ? prior?.since || change.atMs : 0;
  const asked = change.sent ? change.atMs : (prior?.asked ?? null);
  if (
    prior &&
    prior.watermark === watermark &&
    prior.since === since &&
    prior.asked === asked
  )
    return false;
  appendEvent(tx, {
    partition,
    family: READINESS_ATTEMPT,
    entity: target,
    binding: target,
    occurredAtMs: change.atMs,
    body: { watermark, since, asked },
  });
  return true;
}

/** How long full reads have been unsuccessful, and the last request actually
 * sent, once the wait has reached ten minutes. */
export function unansweredReadiness(
  db: Queries,
  { partition, target }: SourceTarget,
  nowMs: number,
): { readonly since: number; readonly asked: number | null } | undefined {
  const attempt = latestReadinessAttempt(db, { partition, target });
  if (!attempt || attempt.since <= 0) return undefined;
  return nowMs - attempt.since >= READINESS_UNANSWERED_MS
    ? { since: attempt.since, asked: attempt.asked }
    : undefined;
}
