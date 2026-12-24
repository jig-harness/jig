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

function settledPullId(
  db: Queries,
  ref: SourceItemRef,
  managed?: { readonly pullId: string },
  sharedOpenings?: SharedPullOpenings,
): string | undefined {
  if (managed) return managed.pullId;
  return managedPulls(db, ref, sharedOpenings?.pulls).at(-1)?.pullId;
}

function settledPull(
  db: Queries,
  ref: SourceItemRef,
  nowMs: number,
  managed?: { readonly pullId: string },
  sharedOpenings?: SharedPullOpenings,
  grantedAtMs?: number,
): SettledPull | undefined {
  const pullId = settledPullId(db, ref, managed, sharedOpenings);
  if (!pullId) return undefined;
  const pull = sourceItemOf(pullId);
  if (!pull) return undefined;
  const { partition, item } = pull;
  const event = latestEvent(db, partition, SETTLEMENT_FAMILY, item);
  const settlement = settlementIn(event?.body);
  if (!event || !settlement || settlement.outcome === "reopened")
    return undefined;
  const earlier =
    ref.item !== item &&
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
  const opened = links?.at(-1);
  const settled = (links ? opened !== undefined : published)
    ? settledPull(db, item, nowMs, opened, sharedOpenings, grantedAtMs)
    : undefined;
  return {
    ...(item.kind === "pull"
      ? pullState(db, workId, item, item, nowMs, links, sharedOpenings)
      : {}),
    ...(settled ? { settled } : {}),
  };
}
