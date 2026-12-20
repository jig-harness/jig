// Scope: one keyed write of an enrolled connector (OP-SRC-05 to OP-SRC-08).
// The grant is checked again inside the deciding transaction, and the complete
// reply is kept in the same decision, so a repeated request gets the original
// reply and changes nothing.
import {
  changed,
  type Decision,
  type Queries,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  checkReplay,
  conflict,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";

export interface ConnectorRequest extends KeyedRequest {
  /** The enrolled host. Its requests keep their identity when its key rotates. */
  readonly hostId: string;
  readonly kind: string;
  readonly payload: unknown;
}

export interface ConnectorReply<Payload> {
  readonly kind: string;
  readonly v: 1;
  readonly id: string;
  readonly replyTo: string;
  readonly payload: Payload;
}

type Refused = Extract<Decision, { ok: false }>;

export type ConnectorOutcome<Payload> =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly reply: ConnectorReply<Payload>;
    }
  | Refused;

interface ConnectorWrite<Payload> {
  readonly operation: string;
  readonly replyKind: string;
  readonly partition: string;
  readonly request: ConnectorRequest;
  /** Throws the refusal when the grant no longer covers the request. */
  readonly checkGrant: () => void;
  readonly decide: (
    tx: Queries,
    nowMs: number,
  ) => { readonly ok: true; readonly payload: Payload } | Refused;
}

/** The kept reply, if it answered this very message. One key belongs to one
 * message ID. */
function priorReply<Payload>(outcome: unknown, messageId: string) {
  const reply = outcome as ConnectorReply<Payload>;
  return reply.replyTo === messageId
    ? { ...unchanged, reply }
    : conflict("key-reused");
}

export function connectorWriter(mutate: RecoveryMutation, now: () => number) {
  const clock = () => safeInteger(now(), "Hub clock");
  return async function write<Payload>({
    operation,
    replyKind,
    partition,
    request,
    checkGrant,
    decide,
  }: ConnectorWrite<Payload>): Promise<ConnectorOutcome<Payload>> {
    const { hostId, kind, payload } = request;
    const identity = replayIdentity(
      hostId,
      operation,
      request,
      { kind, payload },
      clock(),
    );
    // The storage writer wraps whatever a decision throws, so a refused grant
    // rolls the transaction back as a decision and is rethrown here.
    let grantRefusal: unknown;
    const grantHolds = () => {
      try {
        checkGrant();
        return true;
      } catch (error) {
        grantRefusal = error;
        return false;
      }
    };
    const outcome = await mutate<ConnectorOutcome<Payload>>(
      partition,
      ["directory"],
      (tx, opId) => {
        if (!grantHolds()) return refuse("grant-stale");
        const replay = checkReplay(tx, identity, partition);
        if (replay.kind === "conflict") return conflict("key-reused");
        if (replay.kind === "prior")
          return priorReply<Payload>(replay.outcome, request.id);
        const decided = decide(tx, clock());
        if (!decided.ok) return decided;
        if (!grantHolds()) return refuse("grant-stale");
        const reply = {
          kind: replyKind,
          v: 1,
          id: opId,
          replyTo: request.id,
          payload: decided.payload,
        } as const;
        saveReplay(tx, identity, partition, opId, reply);
        return { ...changed, reply };
      },
      { retryKey: identity.key },
    );
    if (grantRefusal !== undefined) throw grantRefusal;
    return outcome;
  };
}

export type ConnectorWriter = ReturnType<typeof connectorWriter>;
