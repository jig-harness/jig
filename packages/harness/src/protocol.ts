// Scope: the worker messages as the harness reads and writes them: through
// the generated worker binding, on the one local channel and in the one
// direction each side uses, so a message that does not fit its closed schema
// is neither acted on nor sent.
import { randomUUID } from "node:crypto";
import {
  type Peer,
  type Read,
  readReply,
  readRequest,
  worker,
  type WorkerCalls,
  writeReply,
  writeRequest,
} from "@jig/protocol/bindings/worker";
import { PROTOCOL } from "./manifest.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

export type OrderName =
  | "pickup.execute"
  | "conflict.resolve"
  | "review.respond"
  | "ci.repair"
  | "followup.execute"
  | "owner.duty";
export type Order = WorkerCalls[OrderName]["request"];
export type Handshake = WorkerCalls["harness.handshake"]["request"];
export type Cancel = WorkerCalls["worker.cancel"]["request"];
export type RefreshAnswer = WorkerCalls["worker.evidence.refresh"]["reply"];

export type Incoming = Order | Handshake | Cancel;

const PEER: Peer = { versions: [PROTOCOL] };
const TO_WORKER = "dispatcher-to-worker";
const FROM_WORKER = "worker-to-dispatcher";

/** The binding's refusals in the harness's words. */
function accepted<T>(read: Read): Outcome<T> {
  if (read.ok) return ok(read.message as T);
  return refuse(
    read.code === "version-incompatible" ? read.code : "invalid-request",
    read.reason,
  );
}

/** A message the dispatcher or a plugin sent. */
export const readIncoming = (body: string): Outcome<Incoming> =>
  accepted(
    readRequest(
      worker,
      {
        method: "stdio",
        path: "",
        listener: "local",
        direction: TO_WORKER,
        body,
      },
      PEER,
      [TO_WORKER],
    ),
  );

export const readRefreshAnswer = (body: string): Outcome<RefreshAnswer> =>
  accepted(readReply(worker, "worker.evidence.refresh", body));

/** A message's own identity. */
export const newId = (): string => randomUUID();

/** A reply to the operation `name`, written when it is one of its replies. */
export function replyBody(
  name: string,
  kind: string,
  replyTo: string | undefined,
  payload: unknown,
  meta?: Readonly<Record<string, unknown>>,
): Outcome<string> {
  const message = {
    kind,
    v: PROTOCOL,
    id: newId(),
    ...(replyTo === undefined ? {} : { replyTo }),
    ...(meta === undefined ? {} : { meta }),
    payload,
  };
  const written = writeReply(worker, name, message);
  return written.ok
    ? ok(written.body)
    : refuse("internal-defect", written.reason);
}

/** The one request the harness makes of the dispatcher. */
export function refreshBody(
  id: string,
  payload: WorkerCalls["worker.evidence.refresh"]["request"]["payload"],
): Outcome<string> {
  const name = "worker.evidence.refresh";
  const message = { kind: name, v: PROTOCOL, id, payload };
  const written = writeRequest(worker, name, message, PEER, {
    direction: FROM_WORKER,
  });
  return written.ok
    ? ok(written.wire.body)
    : refuse("internal-defect", written.reason);
}
