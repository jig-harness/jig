// Scope: Inbox items derived from recorded Hub state, ordered by urgency for a
// person: escalated writes, publications waiting for approval, rounds and
// follow-ups handed to a person beside results whose machine stays away,
// merge-ready pull requests, then remaining exhausted work. Every item stays
// strictly within the viewer's repositories and visible hosts.
import { fleetScopeOn, hostsOn } from "../../core/viewer/access.ts";
import { createHash } from "node:crypto";
import type { EffectTarget, ViewerInboxItem } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { RoundDecision } from "../../drives/round.ts";
import type { RecoveredHubStorage, WorkItem } from "../../storage/index.ts";
import { RESULT_AWAY_MS } from "../../storage/lapse.ts";
import { prepareFrom } from "../../storage/prepare-items.ts";
import { sharedCheckKey } from "../../storage/standing-waits.ts";
import type { ReadTurn } from "../../storage/viewer-read.ts";
import {
  holdIdOf,
  inboxSubjectId,
  mergeReadyInboxId,
  mergeReadyOccurrence,
  publicationInboxId,
  publicationOccurrence,
  retryInboxId,
} from "../../storage/work-id.ts";
import {
  attemptDeclineOf,
  AWAITED_RESULTS,
  awaitsApproval,
  isFollowup,
  isPublished,
  isSettled,
  ROUND_WAIT_EXPIRED,
  time,
} from "./attempt-facts.ts";
import { dueCard } from "./held-back-text.ts";
import {
  inConflict,
  isLiveAttempt,
  isOpenPull,
  readinessOf,
  sourceEnd,
} from "./merge-facts.ts";
import { boundedQuestions, questionItem } from "./question-card.ts";
import { withoutNames } from "./shown-names.ts";
import type { WorkRepository } from "../../storage/work-repositories.ts";
import { type BoundRepository, repositoryNameOf } from "./work-rows.ts";

/** Maximum Inbox items carried in one snapshot or batch part by the contract. */
const MAX_INBOX = 200;

/** Degraded-source marker emitted when more than `MAX_INBOX` items wait. */
const INBOX_TRUNCATED = "inbox:truncated";

export function withInboxTruncation(
  degradedSources: readonly string[],
  truncated: boolean | undefined,
): string[] {
  if (!truncated || degradedSources.includes(INBOX_TRUNCATED))
    return [...degradedSources];
  return [...degradedSources.slice(0, 63), INBOX_TRUNCATED];
}

export interface InboxSnapshot {
  readonly items: readonly ViewerInboxItem[];
  readonly truncated: boolean;
  readonly candidates?: ReadonlyMap<string, WorkItem | undefined>;
  readonly attention?: ReadonlySet<string>;
  readonly reusableSubjects?: ReadonlySet<string>;
  readonly managedPulls?: ManagedPullRoster;
}

const MAX_SUMMARY = 256;

export type InboxStorage = Pick<
  RecoveredHubStorage,
  | "workItem"
  | "prepareItems"
  | "escalatedEffects"
  | "describedEffect"
  | "needsPersonMergeWishes"
  | "hasLiveMergeWish"
  | "inboxCandidateWorkIds"
  | "dashboardUnfinishedWork"
>;

type Attempt = NonNullable<WorkItem["attempt"]>;

interface RankedItem {
  readonly rank: number;
  readonly item: ViewerInboxItem;
  /** Set on a card that speaks for every pull request waiting for one check of
   * a base branch. */
  readonly shared?: { readonly lead: string; readonly prNumber: number };
}

/** Clip text cleanly to the contract's 256-character summary limit. */
function clipSummary(text: string, max = MAX_SUMMARY): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** Plain-language name of the work item for an Inbox summary. */
function itemName({ workId, item }: WorkItem): string {
  const ref =
    item.kind === "pull" && item.prNumber !== null
      ? `PR #${item.prNumber}`
      : item.issueKey
        ? item.issueKey.replace(/^(?=\d+$)/, "#")
        : undefined;
  const parts = [ref, item.title ?? undefined].filter(Boolean);
  return parts.length ? parts.join(" · ") : workId;
}

const EFFECT_KIND_LABELS: Readonly<Record<string, string>> = {
  "git.push": "Branch push",
  "pr.merge": "Pull request merge",
  launch: "Agent launch",
};

const FORGE_WRITE_LABELS: Readonly<Record<string, string>> = {
  "pr-open": "Draft pull request",
  "reply-thread": "Review reply",
  comment: "Pull request comment",
};

const TRACKER_WRITE_LABELS: Readonly<Record<string, string>> = {
  comment: "Issue comment",
  "state-transition": "Issue state update",
  "create-followup": "Follow-up issue",
  assign: "Issue assignment",
  "label-set": "Issue label update",
};

const targetAction = (target: EffectTarget): string =>
  "action" in target && typeof target.action === "string" ? target.action : "";

/** Plain-language description of what write had an unknown outcome. */
function effectWriteLabel(effectKind: string, target: EffectTarget): string {
  const direct = EFFECT_KIND_LABELS[effectKind];
  if (direct) return direct;
  const action = targetAction(target);
  if (effectKind === "forge.write")
    return FORGE_WRITE_LABELS[action] ?? "GitHub write";
  if (effectKind === "tracker.write")
    return TRACKER_WRITE_LABELS[action] ?? "Tracker write";
  return "Write";
}

function publicationSummary(work: WorkItem): string {
  const name = itemName(work);
  if (work.item.kind !== "pull")
    return `Draft pull request waits for approval: ${name}`;
  return work.repair?.newest?.task === "conflict.resolve"
    ? `Conflict resolution waits for approval: ${name}`
    : `Repair round waits for approval: ${name}`;
}

export const inboxItemHash = (item: ViewerInboxItem): string =>
  createHash("sha256").update(JSON.stringify(item)).digest("base64url");

const inboxStamps = new WeakMap<readonly ViewerInboxItem[], string>();

export function inboxStampOf(items: readonly ViewerInboxItem[]): string {
  const saved = inboxStamps.get(items);
  if (saved !== undefined) return saved;
  const stamp = createHash("sha256")
    .update(JSON.stringify(items))
    .digest("base64url");
  inboxStamps.set(items, stamp);
  return stamp;
}

type DescribedEffect = NonNullable<ReturnType<InboxStorage["describedEffect"]>>;

/** Whether whoever sees these hosts beside the work sees this effect. */
export const effectVisible = (
  access: ViewerAccess,
  repoId: string,
  { hostId, hostRevoked }: Pick<DescribedEffect, "hostId" | "hostRevoked">,
): boolean =>
  hostsOn(access, repoId).includes(hostId) ||
  (hostRevoked && fleetScopeOn(access, repoId) === "all");

function publicationEntry(
  work: WorkItem,
  repoId: string,
  hostVisible: boolean,
  nowMs: number,
): RankedItem | undefined {
  const { attempt } = work;
  const publication = attempt?.publication;
  if (
    !attempt ||
    !work.open ||
    !hostVisible ||
    !awaitsApproval(work, nowMs) ||
    publication?.state !== "waiting"
  )
    return undefined;
  const { approvalId, previewDigest: digest, decisionId } = publication;
  return {
    rank: 1,
    item: {
      inboxId: publicationInboxId(approvalId),
      workId: work.workId,
      repoId,
      occurrenceId: publicationOccurrence({
        approvalId,
        attempt: attempt.number,
        digest,
        decisionId,
      }),
      category: "review-ready",
      summary: clipSummary(publicationSummary(work)),
      createdAtMs: Math.max(0, publication.askedAtMs ?? work.changedAtMs),
    },
  };
}

function questionEntry(work: WorkItem, repoId: string): RankedItem | undefined {
  const item =
    work.open || isFollowup(work) ? questionItem(work, repoId) : undefined;
  return (
    item && {
      rank: 1,
      item: {
        ...item,
        summary: clipSummary(`An agent asks a question: ${itemName(work)}`),
      },
    }
  );
}

/** The page has its own words for each summary of a card about stopped rounds,
 * and knows it by how it begins: round-card.ts and standing-wait-card.ts. */
export const ROUND_HANDOFFS: Record<
  Exclude<Extract<RoundDecision, { kind: "person" }>["reason"], "wait-expired">,
  string
> = {
  "no-progress": "Two repair rounds made no progress",
  "round-limit": "Repair limit reached — needs a person",
  "refused-at-source":
    "Machines find it held or closed, Jig does not — needs a person",
};

const MAX_CHECK_NAME = 80;
const quoted = (name: string) => `“${clipSummary(name, MAX_CHECK_NAME)}”`;

type SharedWait = Extract<RoundDecision, { readonly checks: unknown }>;

/** One entry for each check of the base branch that the pull request waits for.
 * The entries of all pull requests about one check have the same ID. */
const baseRedEntries = (
  work: WorkItem,
  repoId: string,
  { checks, baseBranch }: SharedWait,
): RankedItem[] =>
  checks.map((check) => {
    const inboxId = inboxSubjectId(
      "base-red",
      sharedCheckKey(repoId, baseBranch, check),
    );
    const branch = baseBranch
      ? clipSummary(baseBranch, MAX_CHECK_NAME)
      : "the base branch";
    const lead = `${quoted(check.name)} also fails on ${branch} and did not pass there in time — needs a person`;
    return {
      rank: 2,
      shared: { lead, prNumber: work.item.prNumber ?? 0 },
      item: {
        inboxId,
        workId: work.workId,
        repoId,
        occurrenceId: inboxId,
        category: "budget-exhausted",
        summary: clipSummary(`${lead}: ${itemName(work)}`),
        createdAtMs: check.sharedDeadlineAtMs,
      },
    };
  });

/** One card for each check of a base branch, on the oldest pull request that
 * waits for it, with how many do. */
function withSharedCards(entries: readonly RankedItem[]): RankedItem[] {
  const alone = entries.filter(({ shared }) => !shared);
  const byCard = Map.groupBy(
    entries.filter(({ shared }) => shared),
    ({ item }) => item.inboxId,
  );
  return [
    ...alone,
    ...[...byCard.values()].flatMap((cards) => {
      // A pull request can wait for several runs of the check.
      const pulls = [
        ...new Map(cards.map((card) => [card.item.workId, card])).values(),
      ];
      const [oldest] = pulls.toSorted(
        (a, b) => (a.shared?.prNumber ?? 0) - (b.shared?.prNumber ?? 0),
      );
      if (!oldest?.shared || pulls.length === 1) return pulls;
      const { lead, prNumber } = oldest.shared;
      const summary = clipSummary(
        `${lead}: ${pulls.length} pull requests wait, the oldest is PR #${prNumber}`,
      );
      return [{ ...oldest, item: { ...oldest.item, summary } }];
    }),
  ];
}

type ExpiredWait = Extract<RoundDecision, { readonly reason: "wait-expired" }>;

/** Which wait ended without a change, and the checks it waited for. A pull
 * request that Jig could not read says nothing about its repairs, so its card
 * says since when. */
function expiredText(work: WorkItem, expired: ExpiredWait): string {
  const lacking = dueCard(work);
  if (lacking) return `${lacking} — needs a person`;
  const { repair } = work;
  if (expired.waitingFor === "evidence" && repair?.waitSinceMs !== undefined)
    return `Jig could not read enough of it from GitHub since ${time(repair.waitSinceMs)} — needs a person`;
  const checks = "checks" in expired ? expired.checks : [];
  const names = checks.map(({ name }) => quoted(name)).join(", ");
  return `${ROUND_WAIT_EXPIRED[expired.waitingFor]}${names ? ` (${names})` : ""} — needs a person`;
}

const isBaseRed = (decision: RoundDecision): decision is SharedWait =>
  "checks" in decision &&
  decision.waitingFor === "base-red" &&
  decision.checks.length > 0;

export function roundEntries(
  work: WorkItem,
  repoId: string,
  hostVisible: boolean,
): RankedItem[] {
  const decision = work.repair?.decision;
  if (!work.open || decision?.kind !== "person") return [];
  if (isBaseRed(decision)) return baseRedEntries(work, repoId, decision);
  const { reason } = decision;
  const attemptNo = work.attempt?.number ?? 0;
  const expired = reason === "wait-expired" ? decision : undefined;
  const occurrence = expired
    ? `${work.item.headSha}:${expired.waitingFor}:${expired.deadlineAtMs}`
    : String(attemptNo);
  const inboxId = inboxSubjectId(
    "round",
    `${work.workId}:${occurrence}:${reason}`,
  );
  const summary =
    decision.reason === "wait-expired"
      ? expiredText(work, decision)
      : ROUND_HANDOFFS[decision.reason];
  return [
    {
      rank: 2,
      item: {
        inboxId,
        workId: work.workId,
        repoId,
        // A request for one more round names this, so without it the card asks
        // for none.
        occurrenceId: work.repair?.oneMoreRound ?? inboxId,
        category: "budget-exhausted",
        summary: clipSummary(`${summary}: ${itemName(work)}`),
        ...attemptDeclineOf(work, hostVisible),
        createdAtMs: expired?.deadlineAtMs ?? Math.max(0, work.changedAtMs),
      },
    },
  ];
}

function followupEntry(work: WorkItem, repoId: string): RankedItem | undefined {
  if (work.item.kind !== "pull" || work.settled?.followup !== "person")
    return undefined;
  const attemptNo = work.attempt?.number ?? 0;
  const inboxId = isFollowup(work)
    ? retryInboxId(work.workId, attemptNo)
    : inboxSubjectId("followup-manual", work.workId);
  return {
    rank: 2,
    item: {
      inboxId,
      workId: work.workId,
      repoId,
      occurrenceId: inboxId,
      category: "budget-exhausted",
      summary: clipSummary(
        `${
          work.settled.followupRefused
            ? "Machines find the issue of its follow-up held or closed, Jig does not — needs a person"
            : "Follow-up needs a person"
        }: ${itemName(work)}`,
      ),
      createdAtMs: Math.max(0, work.changedAtMs),
    },
  };
}

function unprovenEntry(work: WorkItem, repoId: string): RankedItem | undefined {
  const { workId, followupAwaits: a, changedAtMs, controls } = work;
  if (a?.againAtMs !== null || controls.includes("stop")) return undefined;
  const inboxId = inboxSubjectId("followup-manual", workId);
  const said = a.result
    ? ` (${AWAITED_RESULTS[a.result].replace(/\.$/, "")})`
    : "";
  const msg = `Follow-up needs a person, ${a.key} is not known${said}: ${itemName(work)}`;
  return {
    rank: 2,
    item: {
      inboxId,
      workId,
      repoId,
      occurrenceId: inboxId,
      category: "budget-exhausted",
      summary: clipSummary(msg),
      createdAtMs: Math.max(0, changedAtMs),
    },
  };
}

/** What an attempt still owes that only its host can say or do. A stop gives
 * up an unpublished result, but settles no write. An unknown write counts also
 * after the work was closed, because it still keeps other work waiting, and
 * only a viewer is told of it who may see the host. One that opened its pull
 * request and owes nothing more is ended by the Hub. */
function owedByHost(
  { item, settled, controls }: WorkItem,
  { terminal, publication, hasUnknownWrite }: Attempt,
  hostVisible: boolean,
): string | undefined {
  if (!publication) return undefined;
  const isGivenUp = terminal !== null || controls.includes("stop");
  if (!isGivenUp && publication.state !== "opened")
    // A merged pull request counts while its follow-up is owed.
    return !sourceEnd(item) || settled?.followup
      ? "an unpublished result"
      : undefined;
  return hasUnknownWrite && hostVisible
    ? "a write of unknown outcome"
    : undefined;
}

/** An unpublished result, or a write of unknown outcome beside an open pull
 * request or after a stop, whose host stayed away. The Hub starts nothing in
 * its place, so a person waits for the host, or stops the work of an
 * unpublished result, or revokes the host of an unknown write. */
function awayEntry(
  work: WorkItem,
  repoId: string,
  hostVisible: boolean,
  nowMs: number,
): RankedItem | undefined {
  const { attempt } = work;
  const owed = attempt && owedByHost(work, attempt, hostVisible);
  if (!owed || nowMs < attempt.leaseExpiresAtMs + RESULT_AWAY_MS)
    return undefined;
  const inboxId = inboxSubjectId("away", `${work.workId}:${attempt.number}`);
  return {
    rank: 2,
    item: {
      inboxId,
      workId: work.workId,
      repoId,
      occurrenceId: inboxSubjectId(
        "away",
        `${work.workId}:${attempt.number}:${attempt.leaseExpiresAtMs}`,
      ),
      category: "budget-exhausted",
      summary: clipSummary(`Machine away with ${owed}: ${itemName(work)}`),
      createdAtMs: attempt.leaseExpiresAtMs,
    },
  };
}

const AUTO_OR_HELD_REASONS = new Set([
  "hold",
  "stop",
  "draft",
  "checks",
  "review",
  "jig-working",
]);
const AUTO_REPAIR_REASONS = new Set([
  "check-failed",
  "conflict",
  "threads",
  "findings",
]);
const AUTO_CI_STATUS = new Set(["failed", "running", "queued"]);

function mergeReadyEntry(
  work: WorkItem,
  repoId: string,
  nowMs: number,
  escalatedMerges: ReadonlySet<string>,
  hasLiveWish: boolean,
): RankedItem | undefined {
  if (
    !work.open ||
    !isOpenPull(work.item) ||
    escalatedMerges.has(work.workId) ||
    hasLiveWish ||
    readinessOf(work, nowMs) !== "ready"
  )
    return undefined;
  return {
    rank: 3,
    item: {
      inboxId: mergeReadyInboxId(work.workId, work.item),
      workId: work.workId,
      repoId,
      occurrenceId: mergeReadyOccurrence(work.workId, work.item),
      category: "merge-ready",
      summary: clipSummary(`Ready to merge: ${itemName(work)}`),
      createdAtMs: Math.max(
        0,
        work.pullJudgment?.checkedAtMs ?? work.changedAtMs,
      ),
    },
  };
}

function humanMergeBlocker(
  work: WorkItem,
): { readonly key: string; readonly prefix: string } | undefined {
  const reasons = work.pullJudgment?.reasons;
  if (!reasons) {
    return work.item.approval?.decision === "changes-requested" &&
      !inConflict(work.item) &&
      !AUTO_CI_STATUS.has(work.item.ciStatus ?? "")
      ? { key: "changes-requested", prefix: "Changes requested" }
      : undefined;
  }
  if (reasons.some((reason) => AUTO_OR_HELD_REASONS.has(reason)))
    return undefined;
  if (reasons.includes("human-gate"))
    return { key: "human-gate", prefix: "Merge needs a decision" };
  if (reasons.includes("changes-requested"))
    return { key: "changes-requested", prefix: "Changes requested" };
  if (
    reasons.includes("approval") &&
    !reasons.some((reason) => AUTO_REPAIR_REASONS.has(reason))
  )
    return { key: "approval", prefix: "Approval needed" };
  return undefined;
}

function humanMergeBlockerEntry(
  work: WorkItem,
  repoId: string,
  nowMs: number,
  escalatedMerges: ReadonlySet<string>,
  hasLiveWish: boolean,
): RankedItem | undefined {
  const repairKind = work.repair?.decision.kind;
  const eligible =
    work.open &&
    isOpenPull(work.item) &&
    !work.item.isDraft &&
    !escalatedMerges.has(work.workId) &&
    !hasLiveWish &&
    !isLiveAttempt(work, nowMs) &&
    work.controls.length === 0 &&
    repairKind !== "round" &&
    repairKind !== "wait" &&
    repairKind !== "person";
  if (!eligible) return undefined;
  const blocker = humanMergeBlocker(work);
  if (!blocker) return undefined;
  const ref = work.item.headSha ?? String(work.item.evidenceRevision);
  const inboxId = inboxSubjectId(
    "pull-review",
    `${work.workId}:${ref}:${blocker.key}`,
  );
  return {
    rank: 4,
    item: {
      inboxId,
      workId: work.workId,
      repoId,
      occurrenceId: inboxId,
      category: "review-ready",
      summary: clipSummary(`${blocker.prefix}: ${itemName(work)}`),
      createdAtMs: Math.max(
        0,
        work.pullJudgment?.checkedAtMs ?? work.changedAtMs,
      ),
    },
  };
}

function refusalHoldEntry(
  work: WorkItem,
  repoId: string,
): RankedItem | undefined {
  const hold = work.refusalHold;
  if (!hold) return undefined;
  if (!work.open && work.settled?.settlement.outcome !== "merged")
    return undefined;
  const inboxId = holdIdOf(hold.requestId, "hub");
  return {
    rank: 2,
    item: {
      inboxId,
      workId: work.workId,
      repoId,
      occurrenceId: inboxId,
      category: "budget-exhausted",
      summary: `${clipSummary(
        `Publication refused — ${hold.reason} (${itemName(work)}`,
        MAX_SUMMARY - 1,
      )})`,
      createdAtMs: Math.max(0, work.changedAtMs),
    },
  };
}

function personHoldEntry(
  work: WorkItem,
  repoId: string,
): RankedItem | undefined {
  if (
    work.item.kind !== "pull" ||
    work.settled?.settlement.outcome !== "merged"
  )
    return undefined;
  const hold = work.holds?.find(
    ({ kind, placedBy }) => kind === "hold" && placedBy !== "hub",
  );
  if (!hold) return undefined;
  const { followup } = work.settled;
  const finishedWaiting =
    followup === "working" &&
    work.attempt?.terminal === null &&
    isFollowup(work) &&
    work.attempt.publication !== undefined &&
    work.attempt.publication.state !== "opened" &&
    !work.controls.includes("stop");
  const notBegun =
    followup === "held" &&
    work.attempt?.terminal !== null &&
    work.attempt?.question === undefined;
  if (!finishedWaiting && !notBegun) return undefined;
  const lead = finishedWaiting ? "Follow-up result held" : "Follow-up held";
  return {
    rank: 2,
    item: {
      inboxId: hold.holdId,
      workId: work.workId,
      repoId,
      occurrenceId: hold.holdId,
      category: "budget-exhausted",
      summary: clipSummary(`${lead}: ${itemName(work)}`),
      createdAtMs: Math.max(
        0,
        Math.trunc(hold.placedAtMs ?? 0),
        work.changedAtMs,
      ),
    },
  };
}

function exhaustedEntry(
  work: WorkItem,
  repoId: string,
  hostVisible: boolean,
  writeVisible: boolean,
): RankedItem | undefined {
  const { attempt } = work;
  const eligible =
    work.open &&
    work.item.kind === "issue" &&
    work.controls.length === 0 &&
    attempt !== undefined &&
    attempt.terminal !== null &&
    !isSettled(work) &&
    work.order?.remaining === 0 &&
    !(hostVisible && isPublished(work)) &&
    // The Hub refuses a retry while the outcome of a write is unknown.
    !(writeVisible && attempt.hasUnknownWrite);
  if (!eligible) return undefined;
  const inboxId = retryInboxId(work.workId, attempt.number);
  return {
    rank: 5,
    item: {
      inboxId,
      workId: work.workId,
      repoId,
      occurrenceId: inboxId,
      category: "budget-exhausted",
      summary: clipSummary(`No attempts remain: ${itemName(work)}`),
      ...attemptDeclineOf(work, hostVisible),
      createdAtMs: Math.max(0, work.changedAtMs),
    },
  };
}

/** Work for which this viewer already has a card about a write with an unknown
 * outcome. One who may not see the write's host has none, and still learns that
 * the machine is away. */
interface Escalated {
  readonly escalatedMerges: ReadonlySet<string>;
  readonly escalatedWork: ReadonlySet<string>;
}

type ManagedPullRoster = ReturnType<
  InboxStorage["dashboardUnfinishedWork"]
>["managedPulls"];

function independentInbox(
  managedPulls: ManagedPullRoster | undefined,
  attention: ReadonlySet<string>,
  works: ReadonlyMap<string, WorkItem | undefined>,
): ReadonlySet<string> | undefined {
  // A pull's card can depend on reads of its linked issue. An already owed
  // follow-up with no attempts has independent membership even when held.
  if (!managedPulls || managedPulls.needsFreshSource) return undefined;
  const subjects = new Set([...attention, ...works.keys()]);
  for (const id of works.keys()) if (id.startsWith("pull:")) return undefined;
  return subjects;
}

/** The cards of a damaged item can't be told, so its row stands for them. */
const unreadableIn = (works: ReadonlyMap<string, WorkItem | undefined>) =>
  [...works].flatMap(([workId, work]) => (work?.unreadable ? [workId] : []));

export function createInboxItems({
  storage,
  repositories,
}: {
  readonly storage: InboxStorage;
  readonly repositories: readonly BoundRepository[];
}) {
  const nameOf = repositoryNameOf(repositories);
  const repoOf = (work: WorkItem) => nameOf(work.item);

  function loadWork(
    works: Map<string, WorkItem | undefined>,
    repositoryIds: readonly WorkRepository[],
    workId: string,
  ): WorkItem | undefined {
    if (!works.has(workId))
      works.set(workId, storage.workItem(workId, repositoryIds));
    return works.get(workId);
  }

  function* escalatedEffectEntries(
    access: ViewerAccess,
    repositoryIds: readonly WorkRepository[],
    works: Map<string, WorkItem | undefined>,
  ) {
    const entries: RankedItem[] = [];
    for (const reservationId of storage.escalatedEffects()) {
      yield;
      const described = storage.describedEffect(reservationId);
      if (described?.state !== "escalated") continue;
      const work = loadWork(works, repositoryIds, described.workId);
      const repoId = work && repoOf(work);
      if (!work || !repoId || !effectVisible(access, repoId, described))
        continue;
      const inboxId = inboxSubjectId("effect", reservationId);
      const write = effectWriteLabel(described.effectKind, described.target);
      entries.push({
        rank: 0,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "escalated-effect",
          summary: clipSummary(
            `${write} outcome unknown for ${itemName(work)}`,
          ),
          createdAtMs: Math.max(
            0,
            described.handedOverAtMs ?? work.changedAtMs,
          ),
        },
      });
    }
    return entries;
  }

  function* escalatedMergeEntries(
    repositoryIds: readonly WorkRepository[],
    works: Map<string, WorkItem | undefined>,
  ) {
    const entries: RankedItem[] = [];
    const pullIds = new Set<string>();
    for (const stored of storage.needsPersonMergeWishes()) {
      yield;
      const work = loadWork(works, repositoryIds, stored.pullId);
      const repoId = work && repoOf(work);
      if (!work || !repoId) continue;
      pullIds.add(stored.pullId);
      const inboxId = inboxSubjectId("merge-escalation", stored.wish.requestId);
      entries.push({
        rank: 0,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "escalated-effect",
          summary: clipSummary(`Merge outcome unknown for ${itemName(work)}`),
          createdAtMs: Math.max(
            0,
            stored.wish.settledAtMs ?? stored.wish.askedAtMs,
          ),
        },
      });
    }
    return { entries, pullIds };
  }

  function workEntries(
    work: WorkItem,
    repoId: string,
    access: ViewerAccess,
    nowMs: number,
    { escalatedMerges, escalatedWork }: Escalated,
  ): RankedItem[] {
    const { attempt } = work;
    const hostVisible =
      attempt !== undefined && hostsOn(access, repoId).includes(attempt.hostId);
    const hasLiveWish =
      work.open &&
      isOpenPull(work.item) &&
      storage.hasLiveMergeWish(work.workId, work.item, nowMs);
    return [
      publicationEntry(work, repoId, hostVisible, nowMs),
      refusalHoldEntry(work, repoId),
      personHoldEntry(work, repoId),
      questionEntry(work, repoId),
      ...roundEntries(work, repoId, hostVisible),
      followupEntry(work, repoId),
      unprovenEntry(work, repoId),
      // The card of a write with an unknown outcome comes first.
      escalatedWork.has(work.workId)
        ? undefined
        : awayEntry(work, repoId, hostVisible, nowMs),
      mergeReadyEntry(work, repoId, nowMs, escalatedMerges, hasLiveWish),
      humanMergeBlockerEntry(work, repoId, nowMs, escalatedMerges, hasLiveWish),
      exhaustedEntry(
        work,
        repoId,
        hostVisible,
        // The write of a revoked host is seen by whoever sees the whole fleet.
        hostVisible || escalatedWork.has(work.workId),
      ),
    ].filter((entry): entry is RankedItem => entry !== undefined);
  }

  /** All visible Inbox items for `access` within `repositoryIds`, sorted by
   * urgency rank, then oldest first. */
  function* scan(
    access: ViewerAccess,
    repositoryIds: readonly WorkRepository[],
    nowMs: number,
    keepCandidates = false,
    previousManagedPulls?: ManagedPullRoster,
  ): Generator<void, InboxSnapshot> {
    if (!repositoryIds.length) return { items: [], truncated: false };
    const works = new Map<string, WorkItem | undefined>();
    const found: RankedItem[] = [
      ...(yield* escalatedEffectEntries(access, repositoryIds, works)),
    ];
    const escalatedWork = new Set(found.map(({ item }) => item.workId));
    const merges = yield* escalatedMergeEntries(repositoryIds, works);
    found.push(...merges.entries);
    const escalated = { escalatedMerges: merges.pullIds, escalatedWork };
    const stored = keepCandidates
      ? storage.dashboardUnfinishedWork(
          repositoryIds,
          nowMs,
          previousManagedPulls,
        )
      : undefined;
    const managedPulls = stored?.managedPulls;
    const attention = stored?.members ?? new Set<string>();
    const candidates = storage.inboxCandidateWorkIds(
      repositoryIds,
      nowMs,
      managedPulls?.inbox,
    );
    for (const [index, workId] of candidates.entries()) {
      yield;
      yield* prepareFrom(storage, candidates, index);
      const work = loadWork(works, repositoryIds, workId);
      const repoId = work && repoOf(work);
      if (!work || !repoId || work.unreadable) continue;
      const shown = withoutNames(work, access, repoId);
      found.push(...workEntries(shown, repoId, access, nowMs, escalated));
    }
    // The Inbox caps cards for a reply. All their subjects still need rows.
    if (keepCandidates)
      [...found.map(({ item }) => item.workId), ...unreadableIn(works)].forEach(
        (workId) => {
          attention.add(workId);
        },
      );
    const reusableSubjects = independentInbox(managedPulls, attention, works);
    const entries = withSharedCards(found);
    entries.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.item.createdAtMs - b.item.createdAtMs ||
        (a.item.inboxId < b.item.inboxId ? -1 : 1),
    );
    return {
      items: boundedQuestions(
        entries.slice(0, MAX_INBOX).map(({ item }) => item),
      ),
      truncated: entries.length > MAX_INBOX,
      ...(keepCandidates
        ? {
            candidates: works,
            attention,
            ...(managedPulls ? { managedPulls } : {}),
            ...(reusableSubjects ? { reusableSubjects } : {}),
          }
        : {}),
    };
  }

  return {
    items(...args: Parameters<typeof scan>): InboxSnapshot {
      const reading = scan(...args);
      for (let next = reading.next(); ; next = reading.next())
        if (next.done) return next.value;
    },
    async itemsInSlices(
      turn: ReadTurn,
      ...args: Parameters<typeof scan>
    ): Promise<InboxSnapshot> {
      const reading = scan(...args);
      for (let next = reading.next(); ; next = reading.next()) {
        if (next.done) return next.value;
        await turn();
      }
    },
  };
}
