// Scope: Inbox items derived from recorded Hub state, ordered by urgency for a
// person: escalated writes, publications waiting for approval, rounds and
// follow-ups handed to a person, merge-ready pull requests, then remaining
// exhausted work. Every item stays strictly within the viewer's repositories
// and visible hosts.
import { createHash } from "node:crypto";
import type { EffectTarget, ViewerInboxItem } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage, WorkItem } from "../../storage/index.ts";
import { awaitsApproval, isPublished } from "./attempt-facts.ts";
import { isOpenPull, readinessOf } from "./merge-facts.ts";
import type { BoundRepository } from "./work-rows.ts";

/** Maximum Inbox items carried in one snapshot or batch part by the contract. */
const MAX_INBOX = 200;

/** Degraded-source marker emitted when more than `MAX_INBOX` items wait. */
export const INBOX_TRUNCATED = "inbox:truncated";

export interface InboxSnapshot {
  readonly items: readonly ViewerInboxItem[];
  readonly truncated: boolean;
}

const MAX_SUMMARY = 256;
const MAX_SUBJECT_ID = 128;
const SUBJECT_ID = /^[A-Za-z0-9._:/-]+$/;

export type InboxStorage = Pick<
  RecoveredHubStorage,
  | "workItem"
  | "escalatedEffects"
  | "describedEffect"
  | "needsPersonMergeWishes"
  | "inboxCandidateWorkIds"
>;

interface RankedItem {
  readonly rank: number;
  readonly item: ViewerInboxItem;
}

/** Stable `subjectId` (`<= 128` chars, contract charset) for an Inbox item. */
function inboxSubjectId(prefix: string, key: string): string {
  const direct = `${prefix}:${key}`;
  if (direct.length <= MAX_SUBJECT_ID && SUBJECT_ID.test(direct)) return direct;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return `${prefix}:${digest}`;
}

/** Clip text cleanly to the contract's 256-character summary limit. */
function clipSummary(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SUMMARY) return clean;
  return `${clean.slice(0, MAX_SUMMARY - 1).trimEnd()}…`;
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

/** Plain-language description of what write had an unknown outcome. */
function effectWriteLabel(effectKind: string, target: EffectTarget): string {
  if (effectKind === "git.push") return "Branch push";
  if (effectKind === "pr.merge") return "Pull request merge";
  if (effectKind === "launch") return "Agent launch";
  const action =
    "action" in target && typeof target.action === "string"
      ? target.action
      : "";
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

export const inboxStampOf = (items: readonly ViewerInboxItem[]): string =>
  createHash("sha256").update(JSON.stringify(items)).digest("base64url");

export function createInboxItems({
  storage,
  repositories,
}: {
  readonly storage: InboxStorage;
  readonly repositories: readonly BoundRepository[];
}) {
  const repoNames = new Map(
    repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  const repoOf = (work: WorkItem) =>
    repoNames.get(work.item.repositoryId ?? "");

  function escalatedEffectEntries(
    access: ViewerAccess,
    repositoryIds: readonly string[],
    works: Map<string, WorkItem | undefined>,
  ): RankedItem[] {
    const load = (workId: string) => {
      if (!works.has(workId))
        works.set(workId, storage.workItem(workId, repositoryIds));
      return works.get(workId);
    };
    const entries: RankedItem[] = [];
    for (const reservationId of storage.escalatedEffects()) {
      const described = storage.describedEffect(reservationId);
      const hostVisible =
        described !== undefined &&
        (access.visibleHostIds.includes(described.hostId) ||
          (described.hostRevoked && access.fleetScope === "all"));
      if (described?.state !== "escalated" || !hostVisible) continue;
      const work = load(described.workId);
      const repoId = work && repoOf(work);
      if (!work || !repoId) continue;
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

  function escalatedMergeEntries(
    repositoryIds: readonly string[],
    works: Map<string, WorkItem | undefined>,
  ): { readonly entries: RankedItem[]; readonly pullIds: ReadonlySet<string> } {
    const load = (workId: string) => {
      if (!works.has(workId))
        works.set(workId, storage.workItem(workId, repositoryIds));
      return works.get(workId);
    };
    const entries: RankedItem[] = [];
    const pullIds = new Set<string>();
    for (const stored of storage.needsPersonMergeWishes()) {
      const work = load(stored.pullId);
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
    escalatedMerges: ReadonlySet<string>,
  ): RankedItem[] {
    const entries: RankedItem[] = [];
    const { attempt } = work;
    const hostVisible =
      attempt !== undefined && access.visibleHostIds.includes(attempt.hostId);

    // 1. Publications waiting for approval (host-visible viewers only).
    if (
      work.open &&
      hostVisible &&
      awaitsApproval(work, nowMs) &&
      attempt?.publication?.state === "waiting"
    ) {
      const inboxId = inboxSubjectId(
        "publication",
        attempt.publication.approvalId,
      );
      entries.push({
        rank: 1,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "review-ready",
          summary: clipSummary(publicationSummary(work)),
          createdAtMs: Math.max(
            0,
            attempt.publication.askedAtMs ?? work.changedAtMs,
          ),
        },
      });
    }

    // 2a. Repair rounds handed to a person.
    if (work.open && work.repair?.decision.kind === "person") {
      const { reason } = work.repair.decision;
      const attemptNo = attempt?.number ?? 0;
      const inboxId = inboxSubjectId(
        "round",
        `${work.workId}:${attemptNo}:${reason}`,
      );
      const text =
        reason === "no-progress"
          ? `Two repair rounds made no progress: ${itemName(work)}`
          : `Repair limit reached — needs a person: ${itemName(work)}`;
      entries.push({
        rank: 2,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "budget-exhausted",
          summary: clipSummary(text),
          createdAtMs: Math.max(0, work.changedAtMs),
        },
      });
    }

    // 2b. Follow-ups handed to a person (bound to the merged PR so each
    // merge appears once even if the issue already closed).
    if (work.item.kind === "pull" && work.settled?.followup === "person") {
      const attemptNo = attempt?.number ?? 0;
      const inboxId = inboxSubjectId("followup", `${work.workId}:${attemptNo}`);
      entries.push({
        rank: 2,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "budget-exhausted",
          summary: clipSummary(`Follow-up needs a person: ${itemName(work)}`),
          createdAtMs: Math.max(0, work.changedAtMs),
        },
      });
    }

    // 3. Pull requests ready to merge.
    if (
      work.open &&
      isOpenPull(work.item) &&
      !escalatedMerges.has(work.workId) &&
      readinessOf(work, nowMs) === "ready"
    ) {
      const ref = work.item.headSha ?? String(work.item.evidenceRevision);
      const inboxId = inboxSubjectId("merge-ready", `${work.workId}:${ref}`);
      entries.push({
        rank: 3,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "merge-ready",
          summary: clipSummary(`Ready to merge: ${itemName(work)}`),
          createdAtMs: Math.max(
            0,
            work.pullJudgment?.checkedAtMs ?? work.changedAtMs,
          ),
        },
      });
    }

    // 4. Exhausted open issues (the rest).
    if (
      work.open &&
      work.item.kind === "issue" &&
      work.controls.length === 0 &&
      attempt !== undefined &&
      attempt.terminal !== null &&
      work.settled === undefined &&
      work.order?.remaining === 0 &&
      !(hostVisible && isPublished(work))
    ) {
      const inboxId = inboxSubjectId(
        "exhausted",
        `${work.workId}:${attempt.number}`,
      );
      entries.push({
        rank: 4,
        item: {
          inboxId,
          workId: work.workId,
          repoId,
          occurrenceId: inboxId,
          category: "budget-exhausted",
          summary: clipSummary(`No attempts remain: ${itemName(work)}`),
          createdAtMs: Math.max(0, work.changedAtMs),
        },
      });
    }

    return entries;
  }

  return {
    /** All visible Inbox items for `access` within `repositoryIds`, sorted by
     * urgency rank, then oldest first, bounded to the protocol limit with an
     * explicit `truncated` flag when more items exist. */
    items(
      access: ViewerAccess,
      repositoryIds: readonly string[],
      nowMs: number,
    ): InboxSnapshot {
      if (!repositoryIds.length) return { items: [], truncated: false };
      const works = new Map<string, WorkItem | undefined>();
      const entries: RankedItem[] = [
        ...escalatedEffectEntries(access, repositoryIds, works),
      ];
      const merges = escalatedMergeEntries(repositoryIds, works);
      entries.push(...merges.entries);
      for (const workId of storage.inboxCandidateWorkIds(
        repositoryIds,
        nowMs,
      )) {
        const work = works.has(workId)
          ? works.get(workId)
          : storage.workItem(workId, repositoryIds);
        works.set(workId, work);
        const repoId = work && repoOf(work);
        if (!work || !repoId) continue;
        entries.push(
          ...workEntries(work, repoId, access, nowMs, merges.pullIds),
        );
      }
      entries.sort(
        (a, b) =>
          a.rank - b.rank ||
          a.item.createdAtMs - b.item.createdAtMs ||
          (a.item.inboxId < b.item.inboxId ? -1 : 1),
      );
      return {
        items: entries.slice(0, MAX_INBOX).map(({ item }) => item),
        truncated: entries.length > MAX_INBOX,
      };
    },
  };
}
