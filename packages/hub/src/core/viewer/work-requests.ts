import type {
  RequestRecordedReply,
  RequestStatusReply,
  WorkHoldRequest,
  WorkReleaseRequest,
  WorkRetryRequest,
  WorkStopRequest,
} from "@jig/protocol/contract";
import { compareStrings, sha256 } from "./authority.ts";
import {
  type Awaitable,
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerFailure,
  type ViewerResult,
} from "./ports.ts";

import { type NameableHold, unnamedTarget } from "./shown-target.ts";

export type WorkRequest =
  | WorkRetryRequest
  | WorkHoldRequest
  | WorkReleaseRequest
  | WorkStopRequest;

export type RequestReceipt = Pick<
  RequestRecordedReply["payload"],
  "requestId" | "requestRevision" | "state" | "recordedAtMs"
>;
export type RequestStatus = Pick<
  RequestStatusReply["payload"],
  | "requestId"
  | "requestRevision"
  | "verb"
  | "targetId"
  | "state"
  | "recordedAtMs"
  | "updatedAtMs"
>;

export interface ScopedWork {
  repoId: string;
  evidenceRevision: number;
  activeAttempt: number | null;
  /** The latest attempt, whether it still runs or has ended. */
  newestAttempt: number | null;
  /** What a release of this work can name. */
  holds: readonly NameableHold[];
  held: boolean;
  humanStopped: boolean;
}

export interface RequestKey {
  instanceId: string;
  principalId: string;
  operation: WorkRequest["kind"];
  key: string;
}

export interface AcceptedWorkRequest {
  key: RequestKey;
  payloadDigest: string;
  request: WorkRequest;
  repoId: string;
  receipt: RequestReceipt;
  attempt: number | null;
}

/** A request's retry identity and the digest of its canonical arguments. */
export interface WorkRequestIdentity extends RequestKey {
  payloadDigest: string;
}

/**
 * One synchronous decision inside the Hub's single writer. Rows recorded here
 * are appended to the recovery log and committed after the decision returns,
 * and only when it returns success.
 */
export interface WorkRequestTransaction {
  /** The Hub clock, read after the writer was taken. */
  readonly nowMs: number;
  /** Includes retained work identity so accepted requests stay replayable as work advances. */
  work(workId: string): ViewerResult<ScopedWork>;
  replay(key: RequestKey): ViewerResult<
    | {
        payloadDigest: string;
        repoId: string;
        receipt: RequestReceipt;
      }
    | undefined
  >;
  /** Apply the request's rows, its receipt and its effect on the work. */
  record(decision: AcceptedWorkRequest): ViewerResult<undefined>;
}

export interface ViewerWorkStore {
  /** Owns the writer, checks the grant inside it and rolls back unless `decide` succeeds. */
  write<T>(
    access: ViewerAccess,
    identity: WorkRequestIdentity,
    signal: AbortSignal,
    decide: (transaction: WorkRequestTransaction) => ViewerResult<T>,
  ): Promise<ViewerResult<T>>;
  findRequest(
    requestId: string,
    signal: AbortSignal,
  ): Awaitable<ViewerResult<RequestStatus & { repoId: string }>>;
}

/** Operator argument objects are flat. Hash the sorted payload independently of the envelope. */
const canonicalWorkArguments = (payload: WorkRequest["payload"]): string =>
  JSON.stringify(
    payload,
    Object.keys(payload)
      .filter((key) => key !== "idempotencyKey")
      .sort(compareStrings),
  );

/** In code points, as the protocol contract counts them. */
const reasonLimits: Readonly<Record<string, number>> = {
  "work.retry": 256,
  "work.hold": 512,
  "work.release": 512,
  "work.stop": 256,
} satisfies Record<WorkRequest["kind"], number>;

/** Refuse a reason over its request's limit, without repeating the text. */
export function overlongReason(
  kind: string,
  reason: unknown,
): ViewerFailure | undefined {
  const limit = Object.hasOwn(reasonLimits, kind)
    ? reasonLimits[kind]
    : undefined;
  return limit !== undefined &&
    typeof reason === "string" &&
    [...reason].length > limit
    ? refuse(
        "invalid-request",
        `The reason is too long. It can have at most ${limit} characters.`,
      )
    : undefined;
}

function precondition(request: WorkRequest, work: ScopedWork, now: number) {
  if (
    "expectedEvidenceRevision" in request.payload &&
    request.payload.expectedEvidenceRevision !== work.evidenceRevision
  )
    return refuse(
      "stale-revision",
      "The work evidence changed. Read the current work before making a new request.",
    );
  if (request.kind === "work.retry" && (work.held || work.humanStopped))
    return refuse("work-stopped", "The work is held or stopped.");
  if (
    request.kind === "work.hold" &&
    request.payload.holdUntilAtMs !== undefined &&
    request.payload.holdUntilAtMs <= now
  )
    return refuse(
      "invalid-request",
      "The hold deadline must be in the future.",
    );
  if (
    request.kind === "work.stop" &&
    ((request.payload.attempt !== undefined &&
      request.payload.attempt !== work.activeAttempt) ||
      (request.payload.scope === "attempt" && work.activeAttempt === null))
  )
    return refuse(
      "stale-revision",
      "The requested attempt is no longer active.",
    );
  return unnamedTarget(request, work);
}

export function createWorkRequests(store: ViewerWorkStore) {
  return {
    async record(
      access: ViewerAccess,
      request: WorkRequest,
      signal: AbortSignal,
    ): Promise<ViewerResult<RequestReceipt>> {
      if (
        !access.capabilities.includes("work.operate") ||
        ((request.kind === "work.stop" || request.kind === "work.release") &&
          access.principalKind !== "human")
      )
        return refuse(
          "outside-scope",
          "The operator request is outside the viewer's grant.",
        );
      const { payload } = request;
      if (
        Object.values(payload).some(
          (value) => typeof value === "string" && !value.isWellFormed(),
        )
      )
        return refuse(
          "invalid-request",
          "The request arguments must contain well-formed Unicode.",
        );
      const tooLong = overlongReason(request.kind, payload.reason);
      if (tooLong !== undefined) return tooLong;
      const key: RequestKey = {
        instanceId: access.instanceId,
        principalId: access.principalId,
        operation: request.kind,
        key: payload.idempotencyKey,
      };
      const payloadDigest = await sha256(canonicalWorkArguments(payload));
      return store.write(
        access,
        { ...key, payloadDigest },
        signal,
        (transaction) => {
          const prior = transaction.replay(key);
          if (!prior.ok) return prior;
          if (prior.value !== undefined) {
            if (!access.repositories.includes(prior.value.repoId))
              return refuse(
                "not-found",
                "No such request is visible to the viewer.",
              );
            return prior.value.payloadDigest === payloadDigest
              ? succeed(prior.value.receipt)
              : refuse(
                  "key-reused",
                  "This idempotency key already records a different request.",
                );
          }
          const work = transaction.work(payload.workId);
          if (!work.ok) return work;
          if (!access.repositories.includes(work.value.repoId))
            return refuse(
              "not-found",
              "No such work is visible to the viewer.",
            );
          const now = transaction.nowMs;
          const problem = precondition(request, work.value, now);
          if (problem !== undefined) return problem;
          if (signal.aborted)
            return refuse(
              "deadline-passed",
              "No new request was recorded before the deadline.",
            );
          const receipt: RequestReceipt = {
            requestId: crypto.randomUUID(),
            requestRevision: 1,
            state: "recorded",
            recordedAtMs: now,
          };
          const recorded = transaction.record({
            key,
            payloadDigest,
            request,
            repoId: work.value.repoId,
            receipt,
            attempt: work.value.activeAttempt,
          });
          return recorded.ok ? succeed(receipt) : recorded;
        },
      );
    },
    async show(
      access: ViewerAccess,
      requestId: string,
      signal: AbortSignal,
    ): Promise<ViewerResult<RequestStatus>> {
      if (!access.capabilities.includes("work.read"))
        return refuse(
          "outside-scope",
          "The viewer grant does not include work.read.",
        );
      const found = await store.findRequest(requestId, signal);
      if (!found.ok) return found;
      const { repoId, ...status } = found.value;
      return access.repositories.includes(repoId)
        ? succeed(status)
        : refuse("not-found", "No such request is visible to the viewer.");
    },
  };
}

export type WorkRequests = ReturnType<typeof createWorkRequests>;
