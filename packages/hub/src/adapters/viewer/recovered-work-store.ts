import { isJsonObject } from "@jig/protocol/bindings/cli";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerFailure,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import type {
  AcceptedWorkRequest,
  RequestKey,
  RequestReceipt,
  ViewerWorkStore,
  WorkRequest,
  WorkRequestIdentity,
  WorkRequestTransaction,
} from "../../core/viewer/work-requests.ts";
import {
  HubStorageError,
  type RecoveredHubStorage,
  type StorageRefusal,
  type ViewerWorkAction,
  type ViewerWorkDecision,
  type ViewerWorkRows,
} from "../../storage/index.ts";
import {
  CARRY_OVER_LATE,
  carryClosedPulls,
} from "../../viewer/closed-pulls.ts";
import {
  asSentence,
  forViewer,
  pullOpenReason,
  type PullReader,
  type PullsInTheWay,
  pullsAfterReading,
  type RefusalReader,
} from "../../viewer/linked-pulls.ts";

export interface RecoveredViewerWorkOptions {
  /** The Hub's storage after `recoverHubStorage`: one writer, one recovery log. */
  storage: RecoveredHubStorage;
  /** Check the live proof and effective grant inside the decision. */
  verifyAccess(access: ViewerAccess): ViewerResult<undefined>;
  /** The repository a work item belongs to, or undefined when none is known. */
  repositoryOf(workId: string): string | undefined;
  /** Reads a pull request in the way of a retry again when its state may be
   * out of date, and names it to a viewer who may see it. Without it a retry
   * is refused on what the Hub last read, and the refusal names nothing. */
  pullReader?: PullReader | undefined;
}

const verbs = {
  "work.retry": "retry",
  "work.hold": "hold",
  "work.release": "release",
  "work.stop": "stop",
} as const satisfies Record<WorkRequest["kind"], ViewerWorkAction>;

function failure(code: StorageRefusal): ViewerFailure {
  switch (code) {
    case "stale-revision":
      return refuse(
        "stale-revision",
        "The attempt changed. Open the current Inbox item.",
      );
    case "already-claimed":
      return refuse("budget-exhausted", "An attempt is still running.");
    case "publication-unsettled":
      return refuse("budget-exhausted", "An effect is still unsettled.");
    case "already-published":
      return refuse(
        "budget-exhausted",
        "A prior attempt's pull request is open, merged, or its state is unknown.",
      );
    case "pull-open":
      return refuse(
        "budget-exhausted",
        "A pull request that says it closes the issue is open, or its state is unknown.",
      );
    case "retry-issue-closed":
      return refuse("budget-exhausted", "The issue is closed.");
    case "retry-no-attempt":
      return refuse(
        "budget-exhausted",
        "There is no previous attempt to retry.",
      );
    case "retry-slot-available":
      return refuse(
        "budget-exhausted",
        "The issue already has an attempt available.",
      );
    case "attempts-exhausted":
      return refuse(
        "budget-exhausted",
        "The Hub itself decides on the repair rounds of a pull request. Once they stopped, a person can ask for one more on its Inbox card.",
      );
    case "hold-ended":
      return refuse(
        "stale-revision",
        "This hold or stop is not in force any more. Read the work again.",
      );
    case "hold-unnamed":
      return refuse("work-stopped", "This release names no hold.");
    case "attempt-unnamed":
      return refuse("invalid-request", "This retry names no attempt.");
    case "work-held":
      return refuse(
        "work-stopped",
        "Check the issue for a hold label and have it removed, or ask the repository administrator to correct an unreadable hold-label policy. Then reread the work and use jig hub work retry --attempt with the current attempt and evidence revision.",
      );
    case "busy":
      return refuse("hub-busy", "The Hub work database is locked.");
    case "recovery-paused":
      return refuse(
        "recovery-paused",
        "The Hub must reconcile its work request log before serving requests.",
      );
    default:
      return refuse(
        "internal-defect",
        "The Hub could not complete its work transaction.",
      );
  }
}

const NO_PULL_READER: PullReader = { nameOf: () => undefined };

const pullOpenRefusal = (
  inTheWay: PullsInTheWay,
  reader: RefusalReader,
): ViewerFailure =>
  refuse("budget-exhausted", asSentence(pullOpenReason(inTheWay, reader)));

function isRecordedReceipt(value: unknown): value is RequestReceipt {
  return (
    isJsonObject(value) &&
    typeof value.requestId === "string" &&
    value.state === "recorded" &&
    value.requestRevision === 1 &&
    typeof value.recordedAtMs === "number" &&
    Number.isSafeInteger(value.recordedAtMs) &&
    value.recordedAtMs >= 0
  );
}

function storedReplay(outcome: unknown) {
  if (
    !isJsonObject(outcome) ||
    !isRecordedReceipt(outcome.receipt) ||
    typeof outcome.repoId !== "string"
  )
    throw new HubStorageError("invalid-database", "invalid viewer replay");
  return { receipt: outcome.receipt, repoId: outcome.repoId };
}

/**
 * Record viewer work requests as decisions of the recovered coordinator: the
 * same log, writer and pause as every other Hub decision. The decision checks
 * the grant, then the request key, then the work and its evidence.
 */
export function createRecoveredViewerWorkStore(
  options: RecoveredViewerWorkOptions,
): ViewerWorkStore {
  const { storage, verifyAccess, repositoryOf } = options;
  const pullReader = options.pullReader ?? NO_PULL_READER;
  return {
    async write<T>(
      access: ViewerAccess,
      identity: WorkRequestIdentity,
      signal: AbortSignal,
      decide: (transaction: WorkRequestTransaction) => ViewerResult<T>,
    ): Promise<ViewerResult<T>> {
      /** The work whose retry a pull request in the way refused. */
      let pullOpen: string | undefined;
      /** The same, where an earlier attempt of the Hub opened it. */
      let published: string | undefined;
      const decision = (
        rows: ViewerWorkRows,
      ): ViewerWorkDecision<ViewerResult<T>> => {
        const { nowMs } = rows;
        const refused = (value: ViewerFailure) => ({ value, keep: false });
        if (signal.aborted)
          return refused(
            refuse(
              "deadline-passed",
              "The request expired before the work lock was taken.",
            ),
          );
        if (access.grantExpiresAtMs <= nowMs)
          return refused(
            refuse(
              "grant-stale",
              "The work request no longer has a current grant.",
            ),
          );
        if (access.instanceId !== storage.fence.instanceId)
          return refused(
            refuse(
              "instance-mismatch",
              "The viewer access belongs to another Hub instance.",
            ),
          );
        const current = verifyAccess(access);
        if (!current.ok) return refused(current);
        const value = decide({
          nowMs,
          work(workId: string) {
            const repoId = repositoryOf(workId);
            const state =
              repoId === undefined ? undefined : rows.workState(workId);
            return repoId === undefined || state === undefined
              ? refuse("not-found", "No such work is visible to the viewer.")
              : succeed({
                  repoId,
                  evidenceRevision: state.evidenceRevision,
                  activeAttempt: state.activeAttempt,
                  newestAttempt: state.newestAttempt,
                  holds: state.holds,
                  held: state.held,
                  humanStopped: state.stopped,
                });
          },
          replay(key: RequestKey) {
            const found = rows.replay(
              key.principalId,
              verbs[key.operation],
              key.key,
              identity.payloadDigest,
            );
            return succeed(
              found === undefined
                ? undefined
                : {
                    ...storedReplay(found.outcome),
                    payloadDigest: found.payloadDigest,
                  },
            );
          },
          record(decision: AcceptedWorkRequest) {
            const { request, key, receipt, repoId } = decision;
            const { idempotencyKey: _key, reason, ...args } = request.payload;
            const refusal = rows.record({
              action: verbs[request.kind],
              principalId: key.principalId,
              principalKind: access.principalKind,
              key: key.key,
              payloadDigest: decision.payloadDigest,
              requestId: receipt.requestId,
              requestRevision: receipt.requestRevision,
              workId: request.payload.workId,
              repoId,
              attempt: decision.attempt,
              arguments: Object.fromEntries(
                Object.entries(args).filter(([, v]) => v !== undefined),
              ),
              reason: reason ?? null,
              outcome: { receipt, repoId },
              ...(decision.attribution === undefined
                ? {}
                : { attribution: decision.attribution }),
            });
            if (refusal === undefined) return succeed(undefined);
            if (refusal.code === "pull-open") pullOpen = request.payload.workId;
            if (refusal.code === "already-published")
              published = request.payload.workId;
            return refusal.code === "person-required"
              ? refuse(
                  "outside-scope",
                  "The operator request is outside the viewer's grant.",
                )
              : failure(refusal.code);
          },
        });
        return { value, keep: value.ok };
      };
      const attempt = async () => {
        pullOpen = undefined;
        published = undefined;
        const outcome = await storage.decideViewerWork(identity.key, decision);
        return outcome.ok ? outcome.value : failure(outcome.code);
      };
      let first = await attempt();
      const refusedWork = published ?? pullOpen;
      if (refusedWork === undefined) return first;
      // One that closed a moment ago may not be carried over yet.
      const carried = await carryClosedPulls(
        storage,
        refusedWork,
        "retry",
        signal,
      );
      if (carried === "late" && published !== undefined)
        return refuse("hub-busy", asSentence(CARRY_OVER_LATE));
      if (carried === "carried") first = await attempt();
      const workId = pullOpen;
      if (workId === undefined) return first;
      const reader = forViewer(pullReader, access, verifyAccess);
      // A pull request read before its last change may have closed since.
      const inTheWay = await pullsAfterReading(storage, reader, workId, signal);
      if (inTheWay.pulls.length > 0) return pullOpenRefusal(inTheWay, reader);
      const second = await attempt();
      return pullOpen === undefined
        ? second
        : pullOpenRefusal(
            { pulls: storage.linkedPullsInTheWay(pullOpen), unread: [] },
            reader,
          );
    },
    findRequest(requestId: string, signal: AbortSignal) {
      if (signal.aborted)
        return refuse("deadline-passed", "The receipt lookup expired.");
      const found = storage.findViewerRequest(requestId);
      if (!found.ok) return failure(found.code);
      const stored = found.value;
      return stored === undefined
        ? refuse("not-found", "No such request is visible to the viewer.")
        : succeed({
            repoId: stored.repoId,
            requestId: stored.requestId,
            requestRevision: stored.requestRevision,
            verb: `work.${stored.action}` as const,
            targetId: stored.workId,
            state: stored.state,
            recordedAtMs: stored.recordedAtMs,
            updatedAtMs: stored.updatedAtMs,
          });
    },
  };
}
