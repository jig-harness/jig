// Scope: what the effect ledger asks of the hub. `hubEffects` sends it through
// the host's one client, and a test can answer in its place.
import {
  type EffectAbandonRequest,
  type EffectAdmittedReply,
  type EffectConsumeRequest,
  type EffectEscalateRequest,
  type EffectReconcileRequest,
  type EffectReconciledReply,
  type EffectRefusedReply,
  type EffectReserveRequest,
  type EffectReservedReply,
  type EffectStatusReply,
  type EffectStatusRequest,
  isEffectAbandonReply,
  isEffectAdmittedReply,
  isEffectEscalateReply,
  isEffectReconciledReply,
  isEffectRefusedReply,
  isEffectReservedReply,
  isEffectStatusReply,
} from "@jig/protocol/contract";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import {
  isSentTextReply,
  SENT_TEXT_PATH,
  type SentTextRequest,
} from "@jig/protocol/sent-text";
import {
  type HostSigner,
  type HubClient,
  randomId,
} from "@jig/protocol/hub-client";

/** The hub's signed word, or no word at all. Anything else is a defect. */
export function hubCode(error: unknown): string {
  if (error instanceof HubRefusal || error instanceof EnrollmentFailure)
    return error.code;
  throw error;
}

/** Each call throws a HubRefusal for an answer the hub signed, and anything
 * else when it does not know whether the hub decided. */
export interface EffectHub {
  reserve(
    payload: EffectReserveRequest["payload"],
    signal?: AbortSignal,
  ): Promise<EffectReservedReply["payload"]>;
  consume(
    payload: EffectConsumeRequest["payload"],
  ): Promise<EffectAdmittedReply["payload"]>;
  status(
    payload: EffectStatusRequest["payload"],
    signal?: AbortSignal,
  ): Promise<EffectStatusReply["payload"]>;
  abandon(
    payload: EffectAbandonRequest["payload"],
    signal?: AbortSignal,
  ): Promise<void>;
  reconcile(
    payload: EffectReconcileRequest["payload"],
  ): Promise<EffectReconciledReply["payload"]>;
  /** Hand over the text of a write that is about to be escalated. */
  sentText(payload: SentTextRequest["payload"]): Promise<void>;
  escalate(payload: EffectEscalateRequest["payload"]): Promise<void>;
}

/** A person can do without the text, so the escalation does not wait long. */
const SENT_TEXT_MS = 3_000;

/** `signer` is asked for each request, because a rotation replaces the key. */
export function hubEffects(
  client: HubClient,
  signer: () => HostSigner,
): EffectHub {
  async function ask<Reply extends { readonly payload: unknown }>(
    operation: string,
    payload: object,
    isReply: (value: unknown) => value is Reply,
    signal?: AbortSignal,
  ): Promise<Reply["payload"]> {
    const message = { kind: `effect.${operation}`, v: 1, id: randomId() };
    const answer = await client.signed(
      `/v1/effect/${operation}`,
      Object.assign(message, { payload }),
      signer(),
      (value): value is Reply | EffectRefusedReply =>
        isReply(value) || isEffectRefusedReply(value),
      { refusal: isEffectRefusedReply, ...(signal ? { signal } : {}) },
    );
    if (isEffectRefusedReply(answer))
      throw new HubRefusal(
        answer.payload.code,
        `The hub refused this effect at evidence revision ${answer.payload.currentEvidenceRevision}`,
      );
    return answer.payload;
  }

  return {
    reserve: (payload, signal) =>
      ask("reserve", payload, isEffectReservedReply, signal),
    consume: (payload) => ask("consume", payload, isEffectAdmittedReply),
    status: (payload, signal) =>
      ask("status", payload, isEffectStatusReply, signal),
    reconcile: (payload) => ask("reconcile", payload, isEffectReconciledReply),
    async abandon(payload, signal) {
      await ask("abandon", payload, isEffectAbandonReply, signal);
    },
    async sentText(payload) {
      const message = { kind: "effect.sent-text", v: 1, id: randomId() };
      await client.signed(
        SENT_TEXT_PATH,
        Object.assign(message, { payload }),
        signer(),
        isSentTextReply,
        { deadlineMs: SENT_TEXT_MS },
      );
    },
    async escalate(payload) {
      await ask("escalate", payload, isEffectEscalateReply);
    },
  };
}

export const refusedWith = (error: unknown, code: string) =>
  error instanceof HubRefusal && error.code === code;

/** The hub says it also when it stored what was asked and only its answer came
 * too late. */
export const LATE = "deadline-passed";

/** Refusals and lost answers that say nothing of the effect. */
export const PASSING = new Set([
  "hub-unreachable",
  "unverified-reply",
  "hub-busy",
  "rate-limited",
  "recovery-paused",
  "quarantine-active",
  LATE,
  "withdrawn-before-handoff",
  "never-reserved",
  "stale-revision",
]);
