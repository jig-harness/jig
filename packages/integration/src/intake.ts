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

export class PollStopped extends Error {
  readonly code: PollStatus;

  constructor(code: PollStatus) {
    super(code);
    this.code = code;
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
  if (!written.ok) throw new PollStopped("invalid-request");
  const maxBytes = (request.kind === "ci.observed" ? 256 : 1024) * kibibyte;
  if (Buffer.byteLength(written.wire.body) > maxBytes)
    throw new PollStopped("payload-too-large");
}

/** Bound the caller's wait and pass cancellation through to the adapter. */
export async function bounded<T>(
  signal: AbortSignal,
  call: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new PollStopped("deadline-passed");
  let onAbort: () => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new PollStopped("deadline-passed"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([call(), stopped]);
  } catch (error) {
    if (error instanceof PollStopped) throw error;
    if (signal.aborted) throw new PollStopped("deadline-passed");
    throw new PollStopped("dependency-unavailable");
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
    throw new PollStopped("invalid-reply");
}

export async function sendRequest(
  request: IntakeRequest,
  send: IntakeTransport,
  deadline: AbortSignal,
): Promise<IntakeReply> {
  const timeoutMs = request.kind.startsWith("intake.inventory.")
    ? 10_000
    : 5_000;
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(timeoutMs)]);
  const client = createClient(
    integration,
    peer,
    async (wire) => {
      const answer = await send(wire, signal);
      if (Buffer.byteLength(answer) > 256 * kibibyte)
        throw new PollStopped("invalid-reply");
      return answer;
    },
    endpoint,
  );
  const reply = await bounded(signal, () => client.call(request.kind, request));
  if (!reply.ok) throw new PollStopped("invalid-reply");
  const message = reply.message;
  if (message.kind === "error") {
    if (message.replyTo !== undefined && message.replyTo !== request.id)
      throw new PollStopped("invalid-reply");
    throw new PollStopped(message.payload.code);
  }
  if (message.replyTo !== request.id) throw new PollStopped("invalid-reply");
  checkObservationReceipt(request, message);
  return message;
}
