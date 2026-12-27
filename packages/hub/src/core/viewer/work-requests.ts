import { holds, holdsOn, operatesOn } from "./access.ts";
import type {
  RequestRecordedReply,
  RequestStatusReply,
  WorkHoldRequest,
  WorkReleaseRequest,
  WorkRetryRequest,
  WorkStopRequest,
} from "@jig/protocol/contract";
import { sha256 } from "./authority.ts";
import { compareStrings } from "./sorted.ts";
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

/** Durable attribution when a work request enters through a named bridge (ADR-0022). */
export interface WorkRequestAttribution {
  readonly via: "chat";
  readonly bridgeIdentity: string;
  readonly workspaceId: string;
  readonly enterpriseId: string | null;
  readonly chatUserId: string;
  readonly forgeLogin: string;
  readonly principalId: string;
  readonly interactionId: string;
}

export interface AcceptedWorkRequest {
  key: RequestKey;
  payloadDigest: string;
  request: WorkRequest;
  repoId: string;
  receipt: RequestReceipt;
  attempt: number | null;
  attribution?: WorkRequestAttribution;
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

function nonEmptyWellFormed(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim().length > 0 && value.isWellFormed()
  );
}

function validAttribution(
  attribution: WorkRequestAttribution,
  principalId: string,
): boolean {
  return (
    attribution.via === "chat" &&
    attribution.principalId === principalId &&
    nonEmptyWellFormed(attribution.bridgeIdentity) &&
    nonEmptyWellFormed(attribution.workspaceId) &&
    (attribution.enterpriseId === null ||
      nonEmptyWellFormed(attribution.enterpriseId)) &&
    nonEmptyWellFormed(attribution.chatUserId) &&
    nonEmptyWellFormed(attribution.forgeLogin) &&
    nonEmptyWellFormed(attribution.principalId) &&
    nonEmptyWellFormed(attribution.interactionId)
  );
}

function canonicalWorkDigestInput(
  payload: WorkRequest["payload"],
  attribution?: WorkRequestAttribution,
): string {
  const base = canonicalWorkArguments(payload);
  if (attribution === undefined) return base;
  return JSON.stringify({
    arguments: base,
    attribution: {
      bridgeIdentity: attribution.bridgeIdentity,
      chatUserId: attribution.chatUserId,
      enterpriseId: attribution.enterpriseId,
      forgeLogin: attribution.forgeLogin,
      interactionId: attribution.interactionId,
      principalId: attribution.principalId,
      via: attribution.via,
      workspaceId: attribution.workspaceId,
    },
  });
}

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

function heldRetry({ holds }: ScopedWork): ViewerFailure {
  const release = holds.length
    ? "A person can find it with jig hub work show and lift it with jig hub work release --hold. Release any remaining hold or stop at its source."
    : "A person must release it at its source, such as the related work or through the Hub administrator.";
  return refuse(
    "work-stopped",
    `The work is held or stopped. ${release} Then reread the work and use jig hub work retry --attempt with the current attempt and evidence revision.`,
  );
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
    return heldRetry(work);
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

/** Why this access may ask for nothing of this kind, in any repository. */
function outsideGrant(access: ViewerAccess, kind: WorkRequest["kind"]) {
  const may =
    holds(access, "work.operate") &&
    holds(access, "work.read") &&
    ((kind !== "work.stop" && kind !== "work.release") ||
      access.principalKind === "human");
  return may
    ? undefined
    : refuse(
        "outside-scope",
        "The operator request is outside the viewer's grant.",
      );
}

const absentWork = () =>
  refuse("not-found", "No such work is visible to the viewer.");

/** Why this access may not ask this of work in the repository, in the words
 * that work which does not exist gets. */
export const rightsRefusal = (
  access: ViewerAccess,
  kind: WorkRequest["kind"],
  repoId: string,
) =>
  outsideGrant(access, kind) ??
  (operatesOn(access, repoId) ? undefined : absentWork());

export function createWorkRequests(store: ViewerWorkStore) {
  return {
    async record(
      access: ViewerAccess,
      request: WorkRequest,
      signal: AbortSignal,
      options?: { readonly attribution?: WorkRequestAttribution },
    ): Promise<ViewerResult<RequestReceipt>> {
      const outside = outsideGrant(access, request.kind);
      if (outside !== undefined) return outside;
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
      const attribution = options?.attribution;
      if (
        attribution !== undefined &&
        !validAttribution(attribution, access.principalId)
      )
        return refuse(
          "invalid-request",
          "The work request attribution is incomplete or does not match the caller.",
        );
      const tooLong = overlongReason(request.kind, payload.reason);
      if (tooLong !== undefined) return tooLong;
      const key: RequestKey = {
        instanceId: access.instanceId,
        principalId: access.principalId,
        operation: request.kind,
        key: payload.idempotencyKey,
      };
      const payloadDigest = await sha256(
        canonicalWorkDigestInput(payload, attribution),
      );
      return store.write(
        access,
        { ...key, payloadDigest },
        signal,
        (transaction) => {
          const prior = transaction.replay(key);
          if (!prior.ok) return prior;
          if (prior.value !== undefined) {
            if (!operatesOn(access, prior.value.repoId))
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
          if (!operatesOn(access, work.value.repoId)) return absentWork();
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
            ...(attribution === undefined ? {} : { attribution }),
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
      return holdsOn(access, "work.read", repoId)
        ? succeed(status)
        : refuse("not-found", "No such request is visible to the viewer.");
    },
  };
}

export type WorkRequests = ReturnType<typeof createWorkRequests>;
