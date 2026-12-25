// Scope: pull-request publication, settlement and opening-base state for a Work row.
import type { PullJudgment } from "../core/pull-readiness.ts";
import type { Queries } from "./connection.ts";
import { type FollowupState, followupState } from "./followup.ts";
import { wasDoneOutside } from "./outside-work.ts";
import type { PublicationLinks } from "./publication-links.ts";
import {
  managedPulls,
  matchesOpeningBase,
  type SharedPullOpenings,
  startedRepairRounds,
} from "./publication.ts";
import { type Settlement, settlementOf } from "./pull-settlement.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { standingUntil } from "./standing-merge.ts";
import { sourceItemOf } from "./work-id.ts";

export interface SettledPull {
  readonly prNumber: number;
  readonly settlement: Settlement;
  /** Only after a merge. */
  readonly followup?: FollowupState["kind"];
  /** When a follow-up that waits for a request limit goes on. */
  readonly followupUntilMs?: number;
  /** Machines keep finding the issue held or closed, and the Hub does not. */
  readonly followupRefused?: true;
}

export interface PullState {
  readonly autoMergeUntilMs?: number;
  readonly baseChanged?: true;
  /** Neither opened by an attempt of the Hub nor handed over to it. A read
   * with shared openings serves notifications, which do not say it. */
  readonly outside?: true;
  /** Started repair rounds, measured only for a pull request opened here, and
   * the repositories that the hosts named. */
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
): SettledPull | undefined {
  const pullId = settledPullId(db, ref, managed, sharedOpenings);
  if (!pullId) return undefined;
  const pull = sourceItemOf(pullId);
  if (!pull) return undefined;
  const settlement = settlementOf(db, pull);
  if (!settlement || settlement.outcome === "reopened") return undefined;
  const followup = followupState(
    db,
    pullId,
    nowMs,
    sharedOpenings ? { openings: () => sharedOpenings.pulls } : undefined,
  );
  return {
    prNumber: Number(pullId.split(":").at(-1)),
    settlement,
    ...(followup ? { followup: followup.kind } : {}),
    ...(followup?.kind === "waiting"
      ? { followupUntilMs: followup.untilMs }
      : {}),
    ...(followup?.kind === "person" && followup.refused
      ? { followupRefused: true as const }
      : {}),
  };
}

/** What only a pull request has: a base that moved, and a switch in force. */
function pullState(
  db: Queries,
  workId: string,
  ref: SourceItemRef,
  { approval }: SourceItemView,
  nowMs: number,
  branch: string | undefined,
  managed?: readonly { readonly hostId?: string; readonly repoId: string }[],
  sharedOpenings?: SharedPullOpenings,
): PullState {
  const autoMergeUntilMs = standingUntil(db, workId, nowMs);
  const baseChanged =
    approval && !matchesOpeningBase(db, ref, approval.baseRef, sharedOpenings);
  const own = managed ?? managedPulls(db, ref, sharedOpenings?.pulls);
  const repoIds = own.flatMap(({ hostId, repoId }) =>
    hostId === undefined ? [] : [repoId],
  );
  return {
    ...(autoMergeUntilMs === undefined ? {} : { autoMergeUntilMs }),
    ...(baseChanged ? { baseChanged: true } : {}),
    ...(!sharedOpenings && wasDoneOutside(db, ref.partition, own, branch)
      ? { outside: true }
      : {}),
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
  judgment?: Pick<PullJudgment, "headBranch">,
): PullState & { readonly settled?: SettledPull } {
  const links = managed ? (managed.get(workId) ?? []) : undefined;
  const opened = links?.at(-1);
  const settled = (links ? opened !== undefined : published)
    ? settledPull(db, item, nowMs, opened, sharedOpenings)
    : undefined;
  return {
    ...(item.kind === "pull"
      ? pullState(
          db,
          workId,
          item,
          item,
          nowMs,
          judgment?.headBranch?.name,
          links,
          sharedOpenings,
        )
      : {}),
    ...(settled ? { settled } : {}),
  };
}
