import { holdsOn } from "../core/viewer/access.ts";
import type {
  MergeControl,
  MergeStatusReply,
  MergeWithdrawRequest,
  MergeWishRequest,
} from "@jig/protocol/contract";
import type { RequestReceipt } from "../core/viewer/work-requests.ts";
import { forgeLoginFor, type ViewerResult } from "../core/viewer/ports.ts";
import { wishRefusal } from "../work/merge-controls.ts";
import {
  changed,
  HubStorageError,
  type Queries,
  readQuery,
  refuse,
  unchanged,
} from "./connection.ts";
import {
  describeMergePull,
  liveMergeWish,
  type MergeDecisionScope,
  mergePulls,
} from "./merge-pulls.ts";
import {
  currentMergeWish,
  readMergeWish,
  type StoredMergeWish,
  wishByRequest,
  writeMergeWish,
} from "./merge-wish-rows.ts";
import type { WorkItem } from "./work-items.ts";
import { decidedNow, quarantined } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { checkReplay, replayIdentity, saveReplay } from "./replay.ts";
import { mergeReadyOccurrence } from "./work-id.ts";
import { repositoryPaused } from "./source-bindings.ts";

export type MergeCommand = MergeWishRequest | MergeWithdrawRequest;
type Scope = Omit<MergeDecisionScope, "nowMs" | "epoch">;

interface WishCaller extends Scope {
  readonly signal: AbortSignal;
  readonly verify: () => ViewerResult<undefined>;
  readonly newId: () => string;
}

type Show = Pick<MergeStatusReply["payload"], "items" | "truncated">;

// Leave room for the grant and the envelope even at their maximum sizes.
const SHOW_BYTES = 1024 * 1024 - 4096;

function showMerge(
  db: Queries,
  workIds: readonly string[],
  scope: MergeDecisionScope,
): Show {
  const full = workIds.length === 1;
  const items: MergeControl[] = [];
  let bytes = 0;
  for (const workId of workIds) {
    for (const pull of mergePulls(db, workId, scope)) {
      const row = describeMergePull(db, pull, scope, full);
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (items.length >= 50 || bytes > SHOW_BYTES)
        return { items, truncated: true };
      items.push(row);
    }
  }
  return { items };
}

function linkedIssueClosed({
  work,
  origins,
}: {
  work: WorkItem;
  origins: readonly WorkItem[];
}) {
  return [work, ...origins].some(
    ({ item }) =>
      item.kind === "issue" &&
      (item.state === "closed" ||
        item.closedAtMs !== null ||
        item.workflow === "done" ||
        item.workflow === "cancelled"),
  );
}

function standingTerms(pull: WorkItem, mode: StoredMergeWish["wish"]["mode"]) {
  if (mode !== "when-ready") return {};
  const headBranch = pull.pullJudgment?.headBranch;
  return {
    initialDraft: pull.item.isDraft === true,
    ...(headBranch ? { headBranch } : {}),
  };
}

/** Whether the pull request is not any more what the request was made on. */
function movedOn(
  { item, workId }: WorkItem,
  payload: MergeWishRequest["payload"],
) {
  const { expectedOccurrenceId } = payload;
  return (
    item.headSha !== payload.expectedHeadSha ||
    item.approval?.baseRef !== payload.expectedBaseRef ||
    item.evidenceRevision !== payload.expectedEvidenceRevision ||
    (expectedOccurrenceId !== undefined &&
      expectedOccurrenceId !== mergeReadyOccurrence(workId, item))
  );
}

/** The GitHub login under which the person may merge in this repository. */
const mergesAs = (access: WishCaller["access"], repoId: string) =>
  holdsOn(access, "work.merge", repoId)
    ? forgeLoginFor(access, repoId)
    : undefined;

function recordWish(
  db: Queries,
  payload: MergeWishRequest["payload"],
  scope: MergeDecisionScope,
  caller: WishCaller,
) {
  const matching = (function* () {
    for (const pull of mergePulls(db, payload.workId, scope))
      if (pull.number === payload.prNumber) yield pull;
  })();
  const target = matching.next().value;
  if (!matching.next().done) return refuse("not-found");
  if (!target) return refuse("not-found");
  const { item, workId: pullId } = target.pull;
  const { baseSha, headSha, approval, evidenceRevision } = item;
  const baseRef = approval?.baseRef;
  if (!baseSha || !headSha || !baseRef || movedOn(target.pull, payload))
    return refuse("stale-revision");
  const askedBy = mergesAs(caller.access, target.repoId);
  if (!askedBy) return refuse("outside-scope");
  const { nowMs, epoch } = scope;
  if (
    item.repositoryId &&
    repositoryPaused(db, scope.repositories, item.repositoryId, epoch)
  )
    return refuse("recovery-paused");
  const prior = readMergeWish(db, pullId);
  if (prior) {
    const { stage } = liveMergeWish(db, prior, item, scope);
    if (stage !== "ended") return refuse("exclusive-target-conflict");
  }
  const problem = wishRefusal(
    describeMergePull(db, target, scope, false),
    payload,
  );
  if (problem) return refuse(problem);
  if (payload.mode === "when-ready" && linkedIssueClosed(target))
    return refuse("effect-forbidden");
  const wish: StoredMergeWish = {
    pullId,
    repoId: target.repoId,
    workId: target.work.workId,
    heldBy: [target.work, target.pull, ...target.origins].map(
      ({ workId }) => workId,
    ),
    principalId: caller.access.principalId,
    grantRevision: caller.access.grantRevision,
    epoch,
    baseRef,
    baseSha,
    evidenceRevision,
    ...standingTerms(target.pull, payload.mode),
    ...(payload.protectedPathsDigest
      ? { protectedPathsDigest: payload.protectedPathsDigest }
      : {}),
    wish: {
      requestId: caller.newId(),
      headSha,
      mode: payload.mode,
      stage: "waiting",
      askedBy,
      askedAtMs: nowMs,
      endsAtMs: nowMs + (payload.mode === "when-ready" ? 168 : 1) * 3_600_000,
    },
  };
  writeMergeWish(db, wish);
  return { ...changed, repoId: wish.repoId, requestId: wish.wish.requestId };
}

/** Whoever may merge or operate a repository's work may take back a wish. */
const withdraws = (access: MergeDecisionScope["access"], repoId: string) =>
  holdsOn(access, "work.merge", repoId) ||
  holdsOn(access, "work.operate", repoId);

function withdrawWish(
  db: Queries,
  payload: MergeWithdrawRequest["payload"],
  scope: MergeDecisionScope,
) {
  const stored = wishByRequest(db, payload.requestId);
  if (
    !stored ||
    (stored.workId !== payload.workId && stored.pullId !== payload.workId) ||
    !withdraws(scope.access, stored.repoId)
  )
    return refuse("not-found");
  const target = mergePulls(db, stored.pullId, scope).next().value;
  const wish = target
    ? liveMergeWish(db, stored, target.pull.item, scope)
    : currentMergeWish(stored, scope.epoch, scope.nowMs);
  if (
    wish.stage === "verifying" ||
    wish.stage === "merged" ||
    wish.stage === "needs-person"
  )
    return refuse("already-consumed");
  if (wish.stage !== "ended") {
    writeMergeWish(db, {
      ...stored,
      wish: {
        ...wish,
        stage: "ended",
        endReason: "withdrawn",
        settledAtMs: scope.nowMs,
      },
    });
  }
  return { ...changed, repoId: stored.repoId, requestId: wish.requestId };
}

interface Replay {
  readonly repoId: string;
  readonly receipt: RequestReceipt;
}

function readReceipt(value: unknown): Replay {
  const replay = value as Replay | undefined;
  if (
    typeof replay?.repoId !== "string" ||
    typeof replay.receipt?.requestId !== "string" ||
    replay.receipt.state !== "recorded" ||
    replay.receipt.requestRevision !== 1 ||
    !Number.isSafeInteger(replay.receipt.recordedAtMs)
  )
    throw new HubStorageError("invalid-database", "invalid merge wish receipt");
  return replay;
}

/** Whether the person may still ask for this in the repository. */
const decidesOn = (
  access: WishCaller["access"],
  kind: MergeCommand["kind"],
  repoId: string,
) =>
  kind === "merge.wish"
    ? holdsOn(access, "work.merge", repoId)
    : withdraws(access, repoId);

export function mergeWishOperations(
  mutate: RecoveryMutation,
  read: Queries,
  epoch: number,
  now: () => number,
) {
  return {
    showMergeWishes(workIds: readonly string[], caller: Scope): Show {
      return readQuery(() =>
        showMerge(read, workIds, { ...caller, nowMs: now(), epoch }),
      );
    },
    decideMergeWish(message: MergeCommand, caller: WishCaller) {
      const { payload } = message;
      const wish = message.kind === "merge.wish";
      const operation = wish ? "OP-VIEW-16" : "OP-VIEW-17";
      return mutate(
        "work",
        ["directory"],
        (db, opId) => {
          const { nowMs } = decidedNow({ nowMs: 0 }, now);
          if (
            caller.access.audience !== "browser" ||
            caller.access.principalKind !== "human" ||
            !(
              caller.access.capabilities.includes("work.merge") ||
              (!wish && caller.access.capabilities.includes("work.operate"))
            )
          )
            return refuse("outside-scope");
          if (caller.signal.aborted) return refuse("deadline-passed");
          if (caller.access.grantExpiresAtMs <= nowMs)
            return refuse("grant-stale");
          const verified = caller.verify();
          if (!verified.ok) return refuse("grant-stale");
          if (wish && quarantined(db, nowMs)) return refuse("recovery-paused");
          const identity = {
            ...replayIdentity(
              caller.access.principalId,
              operation,
              { id: message.id, idempotencyKey: payload.idempotencyKey },
              payload,
              nowMs,
            ),
            messageId: null,
          };
          const prior = checkReplay(db, identity, "work");
          if (prior.kind === "conflict") return refuse("key-reused");
          if (prior.kind === "prior") {
            const { repoId, receipt } = readReceipt(prior.outcome);
            return decidesOn(caller.access, message.kind, repoId)
              ? { ...unchanged, receipt }
              : refuse("not-found");
          }
          const scope = { ...caller, epoch, nowMs };
          const result =
            message.kind === "merge.wish"
              ? recordWish(db, message.payload, scope, caller)
              : withdrawWish(db, message.payload, scope);
          if (!result.ok) return result;
          const receipt: RequestReceipt = {
            requestId: result.requestId,
            requestRevision: 1,
            state: "recorded",
            recordedAtMs: nowMs,
          };
          saveReplay(db, identity, "work", opId, {
            repoId: result.repoId,
            receipt,
          } satisfies Replay);
          return { ...changed, receipt };
        },
        { retryKey: payload.idempotencyKey },
      );
    },
  };
}
