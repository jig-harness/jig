import {
  createClient,
  integration,
  type Wire,
  writeRequest,
} from "@jig/protocol/bindings/integration";
import type {
  CiObservedRequest,
  ErrorCode,
  ForgeObservedRequest,
  IntakeAcceptedReply,
  IntakeInventoryBoundaryReply,
  IntakeInventoryStartRequest,
  IntakeInventorySubmitRequest,
  TrackerObservedRequest,
} from "@jig/protocol/contract";
import { type PollClock, systemPollClock } from "./clock.ts";

export type ObservationRequest =
  | CiObservedRequest
  | ForgeObservedRequest
  | TrackerObservedRequest;
export type InventoryRequest =
  | IntakeInventoryStartRequest
  | IntakeInventorySubmitRequest;
export type IntakeRequest = ObservationRequest | InventoryRequest;
export type InventoryBoundary = IntakeInventoryBoundaryReply["payload"];
export type InventoryPayload = IntakeInventorySubmitRequest["payload"];
export type IntakeTransport = (
  wire: Wire,
  signal: AbortSignal,
) => Promise<string>;

export type PollStatus =
  | ErrorCode
  | "complete"
  | "incomplete"
  | "page-limit"
  | "spend-limit"
  | "checkpoint-unavailable"
  | "invalid-checkpoint"
  | "invalid-reply"
  | "local-contention";

export interface PollDiagnostic {
  code: PollStatus;
  operation:
    | "checkpoint-open"
    | "checkpoint-read"
    | "checkpoint-parse"
    | "checkpoint-validate"
    | "checkpoint-write"
    | "checkpoint-close"
    | "checkpoint-cleanup"
    | "source-read"
    | "read-pace"
    | "hub-send"
    | "request-validation"
    | "reply-validation"
    | "hub-refusal";
  cause: unknown;
}

export type PollDiagnosticHandler = (diagnostic: PollDiagnostic) => undefined;

export class PollStopped extends Error {
  readonly code: PollStatus;
  readonly operation: PollDiagnostic["operation"] | undefined;

  constructor(code: PollStatus, detail?: Omit<PollDiagnostic, "code">) {
    super(code, detail && { cause: detail.cause });
    this.code = code;
    this.operation = detail?.operation;
  }
}

const permanentBatchRefusalCodes = ["stale-revision", "key-reused"] as const;
type PermanentBatchRefusalCode = (typeof permanentBatchRefusalCodes)[number];

/** Codes that a current or older checkpoint can record for a dropped page. */
export const batchRefusalCodes = [
  "invalid-request",
  ...permanentBatchRefusalCodes,
] as const;
export type BatchRefusalCode = (typeof batchRefusalCodes)[number];

/**
 * The Hub read this request and refused its content for good. The Hub names
 * the request only after decoding it, so a refusal without that name, such as
 * one for a malformed header, says nothing about the batch.
 */
export class BatchRefused extends PollStopped {
  override readonly code: PermanentBatchRefusalCode;

  constructor(code: PermanentBatchRefusalCode, cause: unknown) {
    super(code, { operation: "hub-refusal", cause });
    this.code = code;
  }
}

export interface PollFailure {
  readonly code: PollStatus;
  readonly operation: PollDiagnostic["operation"] | undefined;
  readonly cause: unknown;
  readonly diagnosticErrors: readonly unknown[];
}

const failures = new WeakMap<object, PollFailure>();

/** Attach the private failure detail to a result without serializing it. */
export function attachPollFailure<T extends object>(
  result: T,
  failure: PollFailure,
): T {
  failures.set(result, failure);
  return result;
}

/**
 * The private failure behind a poll result: the failure the run stopped on or,
 * when the run otherwise completed, the last batch the Hub refused for good.
 */
export function pollFailureOf(result: object): PollFailure | undefined {
  return failures.get(result);
}

export function reportDiagnostic(
  handler: PollDiagnosticHandler | undefined,
  failure: PollStopped,
): readonly unknown[] {
  if (!handler || failure.operation === undefined) return [];
  try {
    handler({
      code: failure.code,
      operation: failure.operation,
      cause: failure.cause,
    });
    return [];
  } catch (error) {
    // Preserve the polling outcome and the callback's error for local inspection.
    return [error];
  }
}

const peer = { versions: [1] };
const endpoint = { listener: "host", direction: "client-to-hub" };
const kibibyte = 1024;

export function isIntakeRequest(value: unknown): value is IntakeRequest {
  if (typeof value !== "object" || value === null || !("kind" in value))
    return false;
  switch (value.kind) {
    case "tracker.observed":
    case "forge.observed":
    case "ci.observed":
    case "intake.inventory.start":
    case "intake.inventory.submit":
      return integration.routes[value.kind]?.request?.check(value) === true;
    default:
      return false;
  }
}

export function checkRequest(request: IntakeRequest): void {
  const written = writeRequest(
    integration,
    request.kind,
    request,
    peer,
    endpoint,
  );
  if (!written.ok)
    throw new PollStopped("invalid-request", {
      operation: "request-validation",
      cause: written.reason,
    });
  const maxBytes = (request.kind === "ci.observed" ? 256 : 1024) * kibibyte;
  if (Buffer.byteLength(written.wire.body) > maxBytes)
    throw new PollStopped("payload-too-large");
}

/** Bound the caller's wait and pass cancellation through to the adapter. */
export async function bounded<T>(
  signal: AbortSignal,
  operation: PollDiagnostic["operation"],
  call: () => Promise<T>,
): Promise<T> {
  const interrupted = () =>
    new PollStopped("deadline-passed", { operation, cause: signal.reason });
  if (signal.aborted) throw interrupted();
  let onAbort: () => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(interrupted());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([call(), stopped]);
  } catch (cause) {
    if (cause instanceof PollStopped) throw cause;
    const code = signal.aborted ? "deadline-passed" : "dependency-unavailable";
    throw new PollStopped(code, { operation, cause });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

type IntakeReply = IntakeAcceptedReply | IntakeInventoryBoundaryReply;

function checkObservationReceipt(
  request: IntakeRequest,
  message: IntakeReply,
): void {
  if (!("observations" in request.payload)) return;
  if (
    message.kind !== "intake.accepted" ||
    message.payload.assignedEvidenceRevisions.length !==
      message.payload.acceptedCount ||
    message.payload.acceptedCount + message.payload.ignoredStaleCount !==
      request.payload.observations.length
  )
    throw new PollStopped("invalid-reply", {
      operation: "reply-validation",
      cause: "The receipt does not account for each submitted observation",
    });
}

function badReply(cause: string): PollStopped {
  return new PollStopped("invalid-reply", {
    operation: "reply-validation",
    cause,
  });
}

export async function sendRequest(
  request: IntakeRequest,
  send: IntakeTransport,
  deadline: AbortSignal,
  clock: PollClock = systemPollClock,
): Promise<IntakeReply> {
  const timeoutMs = request.kind.startsWith("intake.inventory.")
    ? 10_000
    : 5_000;
  const requestTimeout = clock.timeout(timeoutMs);
  const signal = AbortSignal.any([deadline, requestTimeout.signal]);
  try {
    const client = createClient(
      integration,
      peer,
      async (wire) => {
        const answer = await send(wire, signal);
        if (Buffer.byteLength(answer) > 256 * kibibyte)
          throw badReply("The reply body exceeds 256 KiB");
        return answer;
      },
      endpoint,
    );
    const reply = await bounded(signal, "hub-send", () =>
      client.call(request.kind, request),
    );
    if (!reply.ok) throw badReply(reply.reason);
    const message = reply.message;
    if (message.kind === "error") {
      if (message.replyTo !== undefined && message.replyTo !== request.id)
        throw badReply("The refusal does not match the request");
      const { code, reason } = message.payload;
      const batchCode = permanentBatchRefusalCodes.find(
        (known) => known === code,
      );
      if (batchCode && message.replyTo === request.id)
        throw new BatchRefused(batchCode, reason);
      throw new PollStopped(code, { operation: "hub-refusal", cause: reason });
    }
    if (message.replyTo !== request.id)
      throw badReply("The acknowledgement does not match the request");
    checkObservationReceipt(request, message);
    return message;
  } finally {
    requestTimeout.clear();
  }
}
