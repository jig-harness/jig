// Scope: what holds a repair round of a pull request back, and since when. One
// place decides it for Work, the pull request's pages and the Inbox. Each whole
// read of the pull keeps the present reason with the time it was first seen, so
// the time outlives a restart.
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import { REPAIR_READ_BOUND_MS, type RoundDecision } from "../drives/round.ts";
import { first, type Queries } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { lacks } from "./item-facts.ts";
import type { recordedVerdict } from "./pull-readiness.ts";
import { openPullsWithLatest } from "./readiness-attempt.ts";
import { pullRepositoryId, repoHoldLabels } from "./repo-hold-labels.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { SourceItemRef } from "./source-model.ts";

export const ROUND_HELD_BACK = "round-held-back";
export const NO_ALLOWED_RUNNER =
  "No runner allowed by dispatch.allowed_providers serves this work.";
export const HOSTS_OUTDATED =
  "Every machine that serves this repository needs an update before it can take this.";
export const baseRefusalKind = (refusal?: string) => {
  if (refusal === HOSTS_OUTDATED) return "outdated";
  if (refusal === NO_ALLOWED_RUNNER) return "disallowed";
  return refusal ? "settings" : undefined;
};

/** What keeps every round of a pull request back, whatever its state. */
export type HoldCause = "stop" | "hold" | "hold-label" | "hold-policy";

/** A decision's reason, that no machine took a round that is due or that each
 * is too old for it, a hold on the pull request, or a base branch other than the one it was opened for. An
 * expired wait keeps the name of the wait. */
export type HeldReason =
  | Exclude<
      Extract<RoundDecision, { reason: string }>["reason"],
      "wait-expired"
    >
  | "due"
  | "machines-outdated"
  | HoldCause
  | "other-base";

export interface HeldBack {
  readonly reason: HeldReason;
  readonly sinceMs: number;
}

/** What holds a round back now. */
export interface Holding {
  readonly reason: HeldReason;
  /** Since when, where other records say so. */
  readonly sinceMs?: number | undefined;
  /** No current read says whether a round would start without the hold. */
  readonly isUnread?: boolean;
  /** No host is there to say whether it is too old, as after a restart. */
  readonly isWithoutHost?: boolean;
  readonly headSha: string;
  readonly attempt: number;
}

/** Reasons that stored state alone decides. The others rest on a read, so they
 * still stand while the newest read has lapsed. */
const WITHOUT_READ: ReadonlySet<HeldReason> = new Set<HeldReason>([
  "working",
  "unsettled",
  "evidence",
  "stop",
  "hold",
  "hold-policy",
  "other-base",
]);

function heldInWork(
  db: Queries,
  workId: string,
  nowMs: number,
): HoldCause | undefined {
  if (repoHoldLabels(db, pullRepositoryId(workId)) === null)
    return "hold-policy";
  const order = lacks(db, workId, "order")
    ? undefined
    : first<{ target: string }>(
        db,
        sql`SELECT target FROM work_order WHERE p='work' AND work_id=${workId}`,
      );
  const target = order?.target ?? workId;
  const controls = blockingControls(db, workId, target, nowMs);
  return controls.includes("stop") ? "stop" : controls[0];
}

export const hasHoldLabel = (
  policy: PullReadinessFacts["policy"] | undefined,
  labels: readonly string[],
): boolean =>
  policy != null && matchedHoldLabel(labels, policy.holdLabels) !== undefined;

/** What keeps every round back, if anything does. */
export function holdOf(
  db: Queries,
  workId: string,
  nowMs: number,
  judgment: ReturnType<typeof recordedVerdict>,
  policy: PullReadinessFacts["policy"] | undefined,
  labels: readonly string[],
): HoldCause | undefined {
  return (
    heldInWork(db, workId, nowMs) ??
    (judgment?.reasons.includes("hold") || hasHoldLabel(policy, labels)
      ? "hold-label"
      : undefined)
  );
}

function keptFor(
  db: Queries,
  { partition, item }: SourceItemRef,
  { headSha, attempt }: Pick<Holding, "headSha" | "attempt">,
): HeldBack | undefined {
  const event = latestEvent(db, partition, ROUND_HELD_BACK, item);
  return event?.body.headSha === headSha && event.body.attempt === attempt
    ? {
        reason: event.body.reason as HeldReason,
        sinceMs: event.occurredAtMs,
      }
    : undefined;
}

/** The reason that this one goes on with. A gap between two whole reads ends
 * none of the reasons that a read had shown, until it is an hour long itself. */
function goesOnWith(
  { reason, sinceMs, isWithoutHost }: Holding,
  kept: HeldBack | undefined,
  nowMs: number,
) {
  if (!kept || kept.reason === reason) return kept;
  if (isWithoutHost && kept.reason === "machines-outdated") return kept;
  const isGap =
    reason === "evidence" &&
    (sinceMs === undefined ||
      sinceMs <= kept.sinceMs ||
      nowMs - sinceMs < REPAIR_READ_BOUND_MS);
  return isGap && !WITHOUT_READ.has(kept.reason) ? kept : undefined;
}

/** What has held a round back for an hour or more. */
export function heldBackAt(
  db: Queries,
  ref: SourceItemRef,
  holding: Holding | undefined,
  nowMs: number,
): HeldBack | undefined {
  if (!holding) return undefined;
  const kept = goesOnWith(holding, keptFor(db, ref, holding), nowMs);
  const sinceMs = Math.min(
    kept?.sinceMs ?? Infinity,
    holding.sinceMs ?? Infinity,
  );
  return nowMs - sinceMs >= REPAIR_READ_BOUND_MS
    ? { reason: kept?.reason ?? holding.reason, sinceMs }
    : undefined;
}

/** Keep what a whole read shows to hold a round back. Only a change of it is
 * written, and only the present reason is kept. */
export function recordHeldBack(
  db: Queries,
  ref: SourceItemRef,
  holding: Holding | undefined,
  nowMs: number,
): void {
  if (holding && goesOnWith(holding, keptFor(db, ref, holding), nowMs)) return;
  const { partition, item } = ref;
  const prior = latestEvent(db, partition, ROUND_HELD_BACK, item);
  if (holding && !holding.isUnread) {
    const { reason, headSha, attempt } = holding;
    appendEvent(db, {
      partition,
      family: ROUND_HELD_BACK,
      entity: item,
      binding: item,
      occurredAtMs: Math.min(nowMs, holding.sinceMs ?? nowMs),
      body: { reason, headSha, attempt },
    });
  }
  if (prior)
    db.run(sql`DELETE FROM event_record WHERE p=${partition}
      AND family=${ROUND_HELD_BACK} AND entity=${item}
      AND revision<=${prior.revision}`);
}

/** When these reasons reach their hour, for an open page to wake without
 * another read of the forge. */
export const heldBackDeadlinesAfter = (fromMs: number) => sql`
  SELECT i.p AS partition,i.item,e.occurred_ms+${REPAIR_READ_BOUND_MS} AS at
  FROM ${openPullsWithLatest(ROUND_HELD_BACK)}
  WHERE h.p>='repo:' AND h.p<'repo;' AND i.source_state='open'
    AND e.occurred_ms>${fromMs - REPAIR_READ_BOUND_MS}`;
