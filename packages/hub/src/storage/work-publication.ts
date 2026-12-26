// Scope: pull-request publication, settlement and opening-base state for a Work row.
import type { PullJudgment } from "../core/pull-readiness.ts";
import type { Queries } from "./connection.ts";
import {
  type AwaitedIssue,
  followupAwaits,
  type TrackerKeys,
} from "./awaited-issue.ts";
import { type FollowupState, followupState } from "./followup.ts";
import { wasDoneOutside } from "./outside-work.ts";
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
import { hasRetrySlot, restIsWanted } from "./retry-slot.ts";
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
  /** A person wants the rest of the issue, and the attempt that a host gave back
   * unused can start it. */
  readonly restWanted?: true;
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
  /** The issue that the follow-up of a listed author's merge waits for. */
  readonly followupAwaits?: AwaitedIssue;
  /** Started repair rounds, measured only for a pull request opened here, and
   * the repositories that the hosts named. */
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

/** Whether another attempt is there after the newest one, and whether a person
 * granted it or only said that they want the rest. */
function availableAttempt(
  db: Queries,
  workId: string,
  followup: SettledPull["followup"],
): Pick<SettledPull, "granted" | "restWanted"> {
  if (hasRetrySlot(db, workId)) return { granted: true };
  const isOver = followup === "done" || followup === "person";
  return isOver && restIsWanted(db, workId) ? { restWanted: true } : {};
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
    ...(grantedAtMs === undefined
      ? {}
      : availableAttempt(db, workIdOf(ref) ?? "", followup?.kind)),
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
  item: SourceItemView,
  nowMs: number,
  branch: string | undefined,
  managed?: readonly { readonly hostId?: string; readonly repoId: string }[],
  sharedOpenings?: SharedPullOpenings,
  trackerKeys?: TrackerKeys,
): PullState {
  const autoMergeUntilMs = standingUntil(db, workId, nowMs);
  const own = managed ?? managedPulls(db, ref, sharedOpenings?.pulls);
  const { approval } = item;
  const awaits =
    own.length || sharedOpenings
      ? undefined
      : followupAwaits(db, item, nowMs, trackerKeys);
  const baseChanged =
    approval && !matchesOpeningBase(db, ref, approval.baseRef, sharedOpenings);
  const repoIds = own.flatMap(({ hostId, repoId }) =>
    hostId === undefined ? [] : [repoId],
  );
  return {
    ...(autoMergeUntilMs === undefined ? {} : { autoMergeUntilMs }),
    ...(baseChanged ? { baseChanged: true } : {}),
    ...(!sharedOpenings && wasDoneOutside(db, ref.partition, own, branch)
      ? { outside: true }
      : {}),
    ...(awaits === undefined ? {} : { followupAwaits: awaits }),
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
  grantedAtMs?: number,
  trackerKeys?: TrackerKeys,
): PullState & { readonly settled?: SettledPull } {
  const links = managed ? (managed.get(workId) ?? []) : undefined;
  const settled = (links ? links.length > 0 : published)
    ? settledPull(db, item, nowMs, links, sharedOpenings, grantedAtMs)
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
          trackerKeys,
        )
      : {}),
    ...(settled ? { settled } : {}),
  };
}
