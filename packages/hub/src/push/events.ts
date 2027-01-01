// Scope: O(1) per-work-item Web Push transition detection and lock-screen-safe
// payload rendering (single notice and burst summary). Never scans all items
// and never places repository names, titles, comments, code, diffs, or secrets
// into notification text.
import { createHash } from "node:crypto";
import {
  MAX_PUSH_READY_COUNT,
  type PushAlertState,
  type PushEventKind,
  type PushNotificationPayload,
  questionNotice,
  QUESTIONS_PATH,
  TASKS_PATH,
  taskNotice,
  type QuestionsTold,
} from "@jig/protocol/web-push";
import { awaitsApproval } from "../adapters/viewer/attempt-facts.ts";
import { readinessOf } from "../adapters/viewer/merge-facts.ts";
import { sharedCheckKey } from "../storage/standing-waits.ts";
import type { StoredMergeWish } from "../storage/merge-wish-rows.ts";
import type { WorkItem } from "../storage/work-items.ts";

export interface PushCandidateEvent {
  readonly workId: string;
  readonly kind: PushEventKind;
  /** Stable transition key used for deduplication across restarts and sweeps. */
  readonly dedupKey: string;
  /** Repository (`owner/name` lower-case) required in the viewer's grant. */
  readonly repoId: string;
  /** Relative dashboard target path (strictly same-origin `/#...`). */
  readonly path: string;
  /** Hub decision serial at which this change was observed. */
  readonly serial: number;
  /** Optional host ID that the viewer must be allowed to see (`publication-waiting`). */
  readonly requiresHostId?: string;
  /** Alarm or recovery state for `token-renewal` notices. */
  readonly alert?: PushAlertState;
  /** What a `topic-questions` notice says: a number, and nothing that was
   * asked. Such an event belongs to no repository, so its `repoId` is empty. */
  readonly questions?: QuestionsTold;
  /** Whether these are tasks, which are told in words of their own. */
  readonly areTasks?: true;
}

export interface PullReadyUpdate {
  readonly workId: string;
  readonly repoId: string;
  readonly expiresAtMs: number | null;
}

export interface WorkInspection {
  readonly events: readonly PushCandidateEvent[];
  readonly readyPull?: PullReadyUpdate;
}

interface InspectContext {
  readonly work: WorkItem;
  readonly repoId: string;
  readonly serial: number;
  readonly nowMs: number;
  readonly encodedId: string;
}

function readyPullResult(ctx: InspectContext): {
  readonly event?: PushCandidateEvent;
  readonly readyPull?: PullReadyUpdate;
} {
  const { work, repoId, serial, nowMs, encodedId } = ctx;
  if (work.item.kind !== "pull") return {};
  const ready = readinessOf(work, nowMs) === "ready";
  const readyPull: PullReadyUpdate = {
    workId: work.workId,
    repoId,
    expiresAtMs: ready ? (work.item.readinessExpiresAtMs ?? null) : null,
  };
  if (!ready || !work.item.headSha) return { readyPull };
  return {
    readyPull,
    event: {
      workId: work.workId,
      kind: "pr-ready",
      dedupKey: `pr-ready:${work.workId}:${work.item.headSha}`,
      repoId,
      path: `/#merge/${encodedId}`,
      serial,
    },
  };
}

function approvalEvent(ctx: InspectContext): PushCandidateEvent | undefined {
  const { work, repoId, serial, nowMs, encodedId } = ctx;
  const attempt = work.attempt;
  if (!awaitsApproval(work, nowMs) || attempt?.publication?.state !== "waiting")
    return undefined;
  return {
    workId: work.workId,
    kind: "publication-waiting",
    dedupKey: `publication-waiting:${work.workId}:${attempt.number}:${attempt.publication.approvalId}`,
    repoId,
    path: `/#work/${encodedId}`,
    serial,
    requiresHostId: attempt.hostId,
  };
}

function followupEvent(ctx: InspectContext): PushCandidateEvent | undefined {
  const { work, repoId, serial, encodedId } = ctx;
  if (work.settled?.followup !== "person") return undefined;
  const attemptNo = work.attempt?.number ?? 0;
  return {
    workId: work.workId,
    kind: "followup-failed",
    dedupKey: `followup-failed:${work.workId}:${attemptNo}`,
    repoId,
    path: `/#work/${encodedId}`,
    serial,
  };
}

/** What a person is told of the repair rounds, once for each key. An expired
 * wait names its deadline, so a card that comes back is told again. All pull
 * requests that wait for one check of a base branch have the same key. */
function repairKeys(work: WorkItem, repoId: string): readonly string[] {
  const decision = work.repair?.decision;
  if (decision?.kind !== "person") return [];
  const key = `repair:${work.workId}:${work.attempt?.number ?? 0}:${decision.reason}`;
  if (decision.reason !== "wait-expired") return [key];
  const { waitingFor, deadlineAtMs } = decision;
  if (waitingFor !== "base-red" || !decision.checks.length)
    return [`${key}:${waitingFor}:${deadlineAtMs}`];
  const { checks, baseBranch } = decision;
  return checks.map(
    (check) => `base-red:${sharedCheckKey(repoId, baseBranch, check)}`,
  );
}

function parkedEvents(
  ctx: InspectContext,
  escalatedReservations: readonly string[],
  mergeWish?: StoredMergeWish,
): PushCandidateEvent[] {
  const { work, repoId, serial, encodedId } = ctx;
  const events: PushCandidateEvent[] = escalatedReservations.map(
    (reservation) => ({
      workId: work.workId,
      kind: "need-parked",
      dedupKey: `need-parked:effect:${reservation}`,
      repoId,
      path: `/#work/${encodedId}`,
      serial,
    }),
  );
  if (
    mergeWish?.wish.stage === "needs-person" &&
    !mergeWish.send?.acknowledged
  ) {
    events.push({
      workId: work.workId,
      kind: "need-parked",
      dedupKey: `need-parked:merge:${mergeWish.wish.requestId}`,
      repoId,
      path: `/#merge/${encodedId}`,
      serial,
    });
  }
  for (const key of repairKeys(work, repoId))
    events.push({
      workId: work.workId,
      kind: "need-parked",
      dedupKey: `need-parked:${key}`,
      repoId,
      path: `/#work/${encodedId}`,
      serial,
    });
  return events;
}

/** Extracts push-worthy transitions for a SINGLE changed work item (never scans
 * the full store). */
export function inspectChangedWork(input: {
  readonly work: WorkItem;
  readonly repoId: string;
  readonly serial: number;
  readonly nowMs: number;
  readonly escalatedReservations: readonly string[];
  readonly mergeWish?: StoredMergeWish;
}): WorkInspection {
  const ctx: InspectContext = {
    work: input.work,
    repoId: input.repoId,
    serial: input.serial,
    nowMs: input.nowMs,
    encodedId: encodeURIComponent(input.work.workId),
  };
  const pr = readyPullResult(ctx);
  const events = [
    ...(pr.event ? [pr.event] : []),
    ...[approvalEvent(ctx), followupEvent(ctx)].filter(
      (event): event is PushCandidateEvent => event !== undefined,
    ),
    ...parkedEvents(ctx, input.escalatedReservations, input.mergeWish),
  ];
  return pr.readyPull ? { events, readyPull: pr.readyPull } : { events };
}

/** Every kind but the questions, whose words depend on their number. */
type WorkEventKind = Exclude<PushEventKind, "topic-questions">;

const SINGLE_COPY: Record<
  WorkEventKind,
  { readonly title: string; readonly body: string }
> = {
  "need-parked": {
    title: "Decision waits for you",
    body: "A work item needs your decision in Jig.",
  },
  "pr-ready": {
    title: "Ready to merge",
    body: "A pull request is ready to merge in Jig.",
  },
  "followup-failed": {
    title: "Follow-up failed",
    body: "A merged pull request follow-up needs attention.",
  },
  "publication-waiting": {
    title: "Result waits for approval",
    body: "An agent result is waiting for your approval.",
  },
  "reviewer-silent": {
    title: "A reviewer stopped reporting",
    body: "Open Jig Health to see what is waiting.",
  },
  "token-renewal": {
    title: "Source token alarm",
    body: "Open Jig Health to see which token needs attention.",
  },
};

const BURST_PATH: Record<WorkEventKind, string> = {
  "need-parked": "/#inbox",
  "pr-ready": "/#merge",
  "followup-failed": "/#work",
  "publication-waiting": "/#work",
  "token-renewal": "/#health",
  "reviewer-silent": "/#health",
};

function burstTitle(kind: WorkEventKind, count: number): string {
  switch (kind) {
    case "need-parked":
      return `${count} decisions wait for you`;
    case "pr-ready":
      return `${count} pull requests ready to merge`;
    case "followup-failed":
      return `${count} follow-ups failed`;
    case "publication-waiting":
      return `${count} results wait for approval`;
    case "reviewer-silent":
      return `${count} reviewers stopped reporting`;
    case "token-renewal":
      return `${count} source tokens need attention`;
  }
}

/** Opaque deduplication tag derived from `(instanceId, key)` so neither work
 * IDs nor repository names appear on the lock screen or in notification tags. */
function opaqueTag(instanceId: string, key: string): string {
  return createHash("sha256")
    .update(`${instanceId}\0${key}`)
    .digest("hex")
    .slice(0, 32);
}

type WorkEvent = PushCandidateEvent & { readonly kind: WorkEventKind };
const isWorkEvent = (event: PushCandidateEvent): event is WorkEvent =>
  event.kind !== "topic-questions";

function questionsPayload(
  instanceId: string,
  events: readonly PushCandidateEvent[],
  badge: { readonly readyCount?: number },
): PushNotificationPayload | undefined {
  const told = events.flatMap(({ questions }) => questions ?? []);
  const [first] = told;
  if (!first || told.length !== events.length) return undefined;
  const questions = {
    count: Math.min(
      told.reduce((sum, { count }) => sum + count, 0),
      MAX_PUSH_READY_COUNT,
    ),
    late: first.late,
    ...(first.reported ? { reported: first.reported } : {}),
  };
  const keys = events
    .map(({ dedupKey }) => dedupKey)
    .sort((a, b) => a.localeCompare(b))
    .join("\n");
  return {
    v: 1,
    kind: "topic-questions",
    ...(events[0]?.areTasks
      ? taskNotice(questions)
      : questionNotice(questions)),
    tag: opaqueTag(instanceId, keys),
    path: events[0]?.areTasks ? TASKS_PATH : QUESTIONS_PATH,
    questions,
    ...badge,
  };
}

function singlePushPayload(
  instanceId: string,
  first: WorkEvent,
  badge: { readonly readyCount?: number },
): PushNotificationPayload {
  const clear = first.kind === "token-renewal" && first.alert === "clear";
  const copy = clear
    ? {
        title: "Source token recovered",
        body: "The token works again.",
      }
    : SINGLE_COPY[first.kind];
  return {
    v: 1,
    kind: first.kind,
    title: copy.title,
    body: copy.body,
    tag: opaqueTag(instanceId, first.dedupKey),
    path: first.path,
    ...(first.alert ? { alert: first.alert } : {}),
    ...badge,
  };
}

function burstPushPayload(
  instanceId: string,
  events: readonly WorkEvent[],
  first: WorkEvent,
  badge: { readonly readyCount?: number },
): PushNotificationPayload {
  const sameKind = events.every((event) => event.kind === first.kind);
  const kind = first.kind;
  const isToken = sameKind && kind === "token-renewal";
  const allClear = isToken && events.every((event) => event.alert === "clear");
  const title = allClear
    ? `${events.length} source tokens recovered`
    : sameKind
      ? burstTitle(kind, events.length)
      : `${events.length} items need your attention`;
  const summaryKey = `summary:${sameKind ? kind : "mixed"}:${events
    .map((e) => e.dedupKey)
    .sort((a, b) => a.localeCompare(b))
    .join("\n")}`;
  return {
    v: 1,
    kind,
    title,
    body: allClear ? "The token works again." : "Open Jig to review them.",
    tag: opaqueTag(instanceId, summaryKey),
    path: sameKind ? BURST_PATH[kind] : "/#work",
    ...(isToken ? { alert: allClear ? "clear" : "alarm" } : {}),
    ...badge,
  };
}

/** Builds a lock-screen-safe payload for 1 event or collapses a burst (`>= 2`)
 * into ONE summary notification. Contains no repository name, title, code,
 * secret, or comment body. */
export function buildPushPayload(
  instanceId: string,
  events: readonly PushCandidateEvent[],
  readyCount?: number,
): PushNotificationPayload | undefined {
  const first = events[0];
  if (!first) return undefined;
  const badge =
    readyCount !== undefined &&
    Number.isSafeInteger(readyCount) &&
    readyCount >= 0 &&
    readyCount <= MAX_PUSH_READY_COUNT
      ? { readyCount }
      : {};
  if (!isWorkEvent(first)) return questionsPayload(instanceId, events, badge);
  const work = events.filter(isWorkEvent);
  return work.length === 1
    ? singlePushPayload(instanceId, first, badge)
    : burstPushPayload(instanceId, work, first, badge);
}
