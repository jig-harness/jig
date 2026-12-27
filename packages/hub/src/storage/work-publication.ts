// Scope: pull-request publication, settlement and opening-base state for a Work row.
import type { PullJudgment } from "../core/pull-readiness.ts";
import type { Queries } from "./connection.ts";
import {
  type AwaitedIssue,
  followupAwaits,
  type TrackerKeys,
} from "./awaited-issue.ts";
import { type FollowupState, followupState } from "./followup.ts";
import { linkedPullOpen } from "./linked-pulls.ts";
import { adoptedRestMayStart } from "./merged-rest.ts";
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
import { publicationStanding } from "./retry.ts";
import { hasRetrySlot, restIsWanted } from "./retry-slot.ts";
import { latestEvent } from "./source-events.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { standingUntil } from "./standing-merge.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

/** The settlement that counts for Work, with unfinished follow-ups first. */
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
  /** The Hub would take a person's request to resume the rest of the issue. */
  readonly restOpen?: true;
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

const isFollowupOver = (followup: FollowupState | undefined): boolean =>
  followup?.kind === "done" || followup?.kind === "person";

interface EndedPull {
  readonly pullId: string;
  readonly pull: SourceItemRef;
  readonly prNumber: number;
  readonly event: NonNullable<ReturnType<typeof latestEvent>>;
  readonly settlement: Settlement;
  readonly followup?: FollowupState;
}

const newerEnd = (a: EndedPull, b: EndedPull): EndedPull =>
  b.event.occurredAtMs > a.event.occurredAtMs ||
  (b.event.occurredAtMs === a.event.occurredAtMs && b.prNumber > a.prNumber)
    ? b
    : a;

/** The pull request whose end counts for this item. Any managed pull request
 * that is still open hides earlier ends; among settled ones, an unfinished
 * follow-up comes before a finished one, and otherwise the newest end wins. */
function countingEnd(
  db: Queries,
  pulls: readonly { readonly pullId: string; readonly hostId?: string }[],
  nowMs: number,
  sharedOpenings?: SharedPullOpenings,
): { readonly counted: EndedPull; readonly latestAtMs: number } | undefined {
  const pullIds = [...new Set(pulls.map(({ pullId }) => pullId))];
  if (pullIds.length === 0) return undefined;
  const ended: EndedPull[] = [];
  for (const pullId of pullIds) {
    const pull = sourceItemOf(pullId);
    const event =
      pull && latestEvent(db, pull.partition, SETTLEMENT_FAMILY, pull.item);
    const settlement = settlementIn(event?.body);
    if (!pull || !event || !settlement || settlement.outcome === "reopened")
      return undefined;
    const followup =
      settlement.outcome === "merged"
        ? followupState(
            db,
            pullId,
            nowMs,
            sharedOpenings
              ? { openings: () => sharedOpenings.pulls }
              : undefined,
          )
        : undefined;
    ended.push({
      pullId,
      pull,
      prNumber: Number(pullId.split(":").at(-1)),
      event,
      settlement,
      ...(followup ? { followup } : {}),
    });
  }
  const unfinished = ended.filter(
    (entry) =>
      entry.settlement.outcome === "merged" && !isFollowupOver(entry.followup),
  );
  const counted = (unfinished.length > 0 ? unfinished : ended).reduce(newerEnd);
  const latestAtMs = ended.reduce(
    (max, entry) => Math.max(max, entry.event.occurredAtMs),
    0,
  );
  return { counted, latestAtMs };
}

interface LatestAttempt {
  readonly grantedAtMs: number | undefined;
  readonly remaining: number | undefined;
}

/** Whether the Hub has an attempt ready or would take a person's request for
 * the rest of this issue, following the same publication and adoption rules as
 * retry and offer admission. */
function restState(
  db: Queries,
  workId: string,
  nowMs: number,
  attempt: LatestAttempt | undefined,
  counted: EndedPull,
): Pick<SettledPull, "granted" | "restWanted" | "restOpen"> {
  if (!workId.startsWith("issue:")) return {};
  const standing = publicationStanding(db, workId, nowMs);
  if (standing.obstacle || linkedPullOpen(db, workId)) return {};
  const hasAttempt = attempt?.grantedAtMs !== undefined;
  if (hasAttempt && hasRetrySlot(db, workId)) return { granted: true };
  if (standing.mergedPart) return { restOpen: true };
  const merged = counted.settlement.outcome === "merged";
  // A past publication with no obstacle, or a spent attempt, takes a retry
  // without waiting for the follow-up of a listed author's merge.
  if (hasAttempt && merged && (standing.published || attempt.remaining === 0))
    return { restOpen: true };
  if (standing.published) return {};

  if ((!hasAttempt && !merged) || !adoptedRestMayStart(db, workId, nowMs))
    return {};
  return hasAttempt && restIsWanted(db, workId)
    ? { restWanted: true }
    : { restOpen: true };
}

function settledPull(
  db: Queries,
  ref: SourceItemRef,
  nowMs: number,
  managed?: Parameters<typeof countingEnd>[1],
  sharedOpenings?: SharedPullOpenings,
  attempt?: LatestAttempt,
): SettledPull | undefined {
  const found = countingEnd(
    db,
    managed ?? managedPulls(db, ref, sharedOpenings?.pulls),
    nowMs,
    sharedOpenings,
  );
  if (!found) return undefined;
  const { counted, latestAtMs } = found;
  const { pull, prNumber, settlement, followup } = counted;
  const grantedAtMs = attempt?.grantedAtMs;
  const earlier =
    ref.item !== pull.item &&
    grantedAtMs !== undefined &&
    latestAtMs <= grantedAtMs;
  const workId = workIdOf(ref) ?? "";
  return {
    prNumber,
    settlement,
    ...(earlier ? { earlier } : {}),
    ...restState(db, workId, nowMs, attempt, counted),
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
  attempt?: LatestAttempt,
  trackerKeys?: TrackerKeys,
): PullState & { readonly settled?: SettledPull } {
  const links = managed ? (managed.get(workId) ?? []) : undefined;
  const settled = (links ? links.length > 0 : published)
    ? settledPull(db, item, nowMs, links, sharedOpenings, attempt)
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
