// Scope: pull-request publication, settlement and opening-base state for a Work row.
import type { Queries } from "./connection.ts";
import { type FollowupState, followupState } from "./followup.ts";
import type { PublicationLinks } from "./publication-links.ts";
import {
  managedPulls,
  matchesOpeningBase,
  type SharedPullOpenings,
  startedRepairRounds,
} from "./publication.ts";
import {
  type Settlement,
  SETTLEMENT_FAMILY,
  settlementIn,
} from "./pull-settlement.ts";
import { hasRetrySlot } from "./retry-slot.ts";
import { latestEvent } from "./source-events.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { standingUntil } from "./standing-merge.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

export interface SettledPull {
  readonly prNumber: number;
  readonly settlement: Settlement;
  /** Only after a merge. */
  readonly followup?: FollowupState["kind"];
  /** The newest attempt began after it had ended, so how that attempt ended is
   * what counts now. */
  readonly earlier?: true;
  /** A person granted another attempt that nobody has claimed. */
  readonly granted?: true;
  /** When a follow-up that waits for a request limit goes on. */
  readonly followupUntilMs?: number;
}

interface PullState {
  readonly autoMergeUntilMs?: number;
  readonly baseChanged?: true;
  readonly repairRounds?: {
    readonly count: number;
    readonly repoIds: readonly string[];
  };
}

/** The pull request whose end counts for this item. The ones that were handed
 * over come last whenever they ended, so one that an attempt opened counts
 * instead when it was merged after the last of those had ended. */
function countingEnd(
  db: Queries,
  pulls: readonly { readonly pullId: string; readonly hostId?: string }[],
) {
  const end = (pullId: string | undefined) => {
    const pull = pullId === undefined ? undefined : sourceItemOf(pullId);
    const event =
      pull && latestEvent(db, pull.partition, SETTLEMENT_FAMILY, pull.item);
    const settlement = settlementIn(event?.body);
    return pullId && pull && event && settlement
      ? { pullId, pull, event, settlement }
      : undefined;
  };
  const last = pulls.at(-1);
  const newest = end(last?.pullId);
  if (!newest || last?.hostId !== undefined) return newest;
  const own = end(pulls.findLast(({ hostId }) => hostId !== undefined)?.pullId);
  return own?.settlement.outcome === "merged" &&
    own.event.occurredAtMs > newest.event.occurredAtMs
    ? own
    : newest;
}

function settledPull(
  db: Queries,
  ref: SourceItemRef,
  nowMs: number,
  managed?: Parameters<typeof countingEnd>[1],
  sharedOpenings?: SharedPullOpenings,
  grantedAtMs?: number,
): SettledPull | undefined {
  const counted = countingEnd(
    db,
    managed ?? managedPulls(db, ref, sharedOpenings?.pulls),
  );
  if (!counted || counted.settlement.outcome === "reopened") return undefined;
  const { pullId, pull, event, settlement } = counted;
  const earlier =
    ref.item !== pull.item &&
    grantedAtMs !== undefined &&
    event.occurredAtMs <= grantedAtMs;
  const followup = followupState(
    db,
    pullId,
    nowMs,
    sharedOpenings ? { openings: () => sharedOpenings.pulls } : undefined,
  );
  return {
    prNumber: Number(pullId.split(":").at(-1)),
    settlement,
    ...(earlier ? { earlier } : {}),
    ...(grantedAtMs !== undefined && hasRetrySlot(db, workIdOf(ref) ?? "")
      ? { granted: true as const }
      : {}),
    ...(followup ? { followup: followup.kind } : {}),
    ...(followup?.kind === "waiting"
      ? { followupUntilMs: followup.untilMs }
      : {}),
  };
}

function pullRepairRepoIds(
  db: Queries,
  ref: SourceItemRef,
  managed?: readonly { readonly hostId?: string; readonly repoId: string }[],
  sharedOpenings?: SharedPullOpenings,
): readonly string[] {
  if (managed) {
    return managed.flatMap(({ hostId, repoId }) =>
      hostId === undefined ? [] : [repoId],
    );
  }
  return managedPulls(db, ref, sharedOpenings?.pulls).flatMap(
    ({ attempt, repoId }) => (attempt === undefined ? [] : [repoId]),
  );
}

/** What only a pull request has: a base that moved, and a switch in force. */
function pullState(
  db: Queries,
  workId: string,
  ref: SourceItemRef,
  { approval }: SourceItemView,
  nowMs: number,
  managed?: readonly { readonly hostId?: string; readonly repoId: string }[],
  sharedOpenings?: SharedPullOpenings,
): PullState {
  const autoMergeUntilMs = standingUntil(db, workId, nowMs);
  const baseChanged =
    approval && !matchesOpeningBase(db, ref, approval.baseRef, sharedOpenings);
  const repoIds = pullRepairRepoIds(db, ref, managed, sharedOpenings);
  return {
    ...(autoMergeUntilMs === undefined ? {} : { autoMergeUntilMs }),
    ...(baseChanged ? { baseChanged: true } : {}),
    ...(repoIds.length
      ? {
          repairRounds: {
            count: startedRepairRounds(db, workId).count,
            repoIds,
          },
        }
      : {}),
  };
}

export function publicationFields(
  db: Queries,
  workId: string,
  item: SourceItemView,
  nowMs: number,
  published: boolean,
  managed: PublicationLinks | undefined,
  sharedOpenings?: SharedPullOpenings,
  grantedAtMs?: number,
): PullState & { readonly settled?: SettledPull } {
  const links = managed ? (managed.get(workId) ?? []) : undefined;
  const settled = (links ? links.length > 0 : published)
    ? settledPull(db, item, nowMs, links, sharedOpenings, grantedAtMs)
    : undefined;
  return {
    ...(item.kind === "pull"
      ? pullState(db, workId, item, item, nowMs, links, sharedOpenings)
      : {}),
    ...(settled ? { settled } : {}),
  };
}
