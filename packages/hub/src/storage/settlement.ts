import type { KeyObject } from "node:crypto";
import {
  isLocalBurnAttestation,
  type LocalBurnAttestation,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { validDigest } from "../recovery-log/integrity.ts";
import {
  advanceBurnTip,
  type BurnBinding,
  type BurnTip,
  liveBurnTip,
  MAX_JOURNAL_PROOF_LINKS,
  verifyLocalBurn,
} from "./burn.ts";
import {
  changed,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { storedEffect } from "./effects.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type CheckedHost, decidedNow } from "./records.ts";
import {
  checkedGenerationAndGrant,
  checkReplay,
  conflict,
  grantStale,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";

export interface EffectSettlement extends CheckedHost, KeyedRequest {
  readonly authorityGeneration: number;
  readonly workId: string;
  readonly attempt: number;
  readonly reservationId: string;
  readonly invocationId: string;
}

export interface BurnSettlement extends EffectSettlement {
  readonly proof: LocalBurnAttestation;
  /** Enrollment resolved by the authenticated caller for the original boot. */
  readonly publicKey: KeyObject;
}

function bindingPayload(input: EffectSettlement) {
  return {
    workId: identifier(input.workId),
    attempt: safeInteger(input.attempt, "effect settlement attempt", 1),
    reservationId: identifier(input.reservationId),
    invocationId: identifier(input.invocationId),
  };
}

/** The host's current incarnation owns the effects of its earlier ones. The
 * grant check fences retired incarnations, and each proof stays bound to the
 * incarnation that consumed the effect. */
function matchingEffect(tx: Queries, input: EffectSettlement) {
  const effect = storedEffect(tx, input.reservationId);
  return effect &&
    effect.work_id === input.workId &&
    Number(effect.attempt_no) === input.attempt &&
    effect.host_id === input.hostId &&
    effect.invocation === input.invocationId
    ? effect
    : undefined;
}

function unsettled(effect: NonNullable<ReturnType<typeof storedEffect>>) {
  return (
    effect.status === "possibly-started" ||
    effect.status === "possibly-sent" ||
    effect.status === "running"
  );
}

function burnReply(value: unknown, didChange: boolean) {
  if (
    typeof value !== "object" ||
    !value ||
    !("state" in value) ||
    !("seq" in value) ||
    !("digest" in value) ||
    typeof value.digest !== "string" ||
    !validDigest(value.digest)
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored burn replay receipt",
    );
  const tip: BurnTip = {
    seq: storedInteger(value.seq, "replayed burn tip sequence"),
    digest: value.digest,
  };
  switch (value.state) {
    case "confirmed-absent":
      return {
        ok: true,
        changed: didChange,
        value: { state: value.state, tip },
      } as const;
    case "overtaken":
      return { ...conflict("reconciliation-proof-invalid"), liveTip: tip };
    case "escalated":
      return { ...conflict("escalation-required"), liveTip: tip };
    default:
      throw new HubStorageError(
        "invalid-database",
        "invalid stored burn replay state",
      );
  }
}

function releaseSettledEffect(tx: Queries, input: EffectSettlement) {
  const { workId, attempt, reservationId } = input;
  tx.run(
    sql`UPDATE effect SET status='confirmed-absent' WHERE p='work' AND reservation=${reservationId}`,
  );
  tx.run(sql`UPDATE exclusive_target SET reservation=NULL WHERE p='work' AND reservation=${reservationId}
    AND work_id=${workId} AND attempt_no=${attempt}`);
  tx.run(sql`DELETE FROM exclusive_target WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
    AND EXISTS (SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND terminal IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND status IN ('possibly-started','running','possibly-sent','escalated'))`);
  tx.run(sql`UPDATE work_order SET evaluation=evaluation+1 WHERE p='work' AND work_id=${workId}
    AND EXISTS (SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND terminal IS NULL)`);
  tx.run(sql`UPDATE offer SET status='invalidated' WHERE p='work' AND work_id=${workId} AND status='pending'
    AND evaluation < (SELECT evaluation FROM work_order WHERE p='work' AND work_id=${workId})`);
}

function decideBurn(
  tx: Queries,
  instanceId: string,
  input: BurnSettlement,
  effect: NonNullable<ReturnType<typeof storedEffect>>,
) {
  if (effect.status === "escalated") return conflict("escalation-required");
  if (
    !unsettled(effect) ||
    effect.status === "running" ||
    effect.consume_anchor_seq === null
  )
    return conflict("reconciliation-proof-invalid");
  const binding = {
    instanceId,
    hostId: input.hostId,
    incarnation: effect.boot,
    reservationId: input.reservationId,
    invocationId: input.invocationId,
  };
  const verified = verifyLocalBurn(tx, binding, input.proof, input.publicKey);
  if (verified.kind === "invalid")
    return conflict("reconciliation-proof-invalid");
  if (verified.kind === "overflow") return conflict("escalation-required");
  const resigning = effect.burn_retry_seq !== null;
  if (
    resigning &&
    (Number(effect.burn_retry_seq) !== input.proof.anchoredTipSeq ||
      effect.burn_retry_digest !== input.proof.anchoredTipDigest)
  )
    return conflict("reconciliation-proof-invalid");
  const state = recordBurnResolution(tx, binding, input, verified, resigning);
  return { ok: true, value: { state, ...verified.tip } } as const;
}

function recordBurnResolution(
  tx: Queries,
  binding: BurnBinding,
  input: BurnSettlement,
  verified: Extract<
    ReturnType<typeof verifyLocalBurn>,
    { kind: "verified" | "overtaken" }
  >,
  resigning: boolean,
) {
  const { tip } = verified;
  let state: "confirmed-absent" | "overtaken" | "escalated";
  if (verified.kind === "verified") {
    advanceBurnTip(tx, binding, verified.links);
    releaseSettledEffect(tx, input);
    state = "confirmed-absent";
  } else if (resigning) {
    tx.run(
      sql`UPDATE effect SET status='escalated' WHERE p='work' AND reservation=${input.reservationId}`,
    );
    state = "escalated";
  } else {
    tx.run(sql`UPDATE effect_recovery SET burn_retry_seq=${tip.seq},burn_retry_digest=${tip.digest}
            WHERE p='work' AND reservation=${input.reservationId}`);
    state = "overtaken";
  }
  return state;
}

export function settlementOperations(
  mutate: RecoveryMutation,
  db: Queries,
  instanceId: string,
  now: () => number,
) {
  return {
    burnTip(hostId: string, incarnation: string) {
      const id = {
        instanceId,
        hostId: identifier(hostId),
        incarnation: identifier(incarnation),
      };
      return readQuery(() => liveBurnTip(db, id));
    },
    effectStatus(reservationId: string) {
      const id = identifier(reservationId);
      const effect = readQuery(() => storedEffect(db, id));
      return (
        effect && {
          workId: effect.work_id,
          attempt: Number(effect.attempt_no),
          state: effect.status,
          invocationId: effect.invocation,
        }
      );
    },
    async reconcileLocalBurn(input: BurnSettlement) {
      const { proof } = input;
      const payload = bindingPayload(input);
      const overLimit =
        proof?.chainProof?.length > MAX_JOURNAL_PROOF_LINKS ||
        proof?.checkpointSeq - proof?.baseAnchorSeq > MAX_JOURNAL_PROOF_LINKS;
      const identity =
        !overLimit && isLocalBurnAttestation(proof)
          ? replayIdentity(
              input.hostId,
              "OP-EFF-04",
              input,
              { ...payload, proof },
              input.nowMs,
            )
          : undefined;
      const result = await mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          if (!checkedGenerationAndGrant(tx, decidedNow(input, now)))
            return grantStale;
          const effect = matchingEffect(tx, input);
          if (!effect) return conflict("lease-lost");
          if (!identity)
            return conflict(
              overLimit
                ? "escalation-required"
                : "reconciliation-proof-invalid",
            );
          const replay = checkReplay(tx, identity, "work");
          if (replay.kind === "conflict") return conflict("key-reused");
          if (replay.kind === "prior")
            return { ...unchanged, reply: burnReply(replay.outcome, false) };
          const settled = decideBurn(tx, instanceId, input, effect);
          if (!settled.ok) return settled;
          const { value } = settled;
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, reply: burnReply(value, true) };
        },
        identity ? { retryKey: identity.key } : undefined,
      );
      return result.ok ? result.reply : result;
    },
    escalateEffect(input: EffectSettlement) {
      const payload = bindingPayload(input);
      const identity = replayIdentity(
        input.hostId,
        "OP-EFF-09",
        input,
        payload,
        input.nowMs,
      );
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          if (!checkedGenerationAndGrant(tx, decidedNow(input, now)))
            return grantStale;
          const replay = checkReplay(tx, identity, "work");
          if (replay.kind === "conflict") return conflict("key-reused");
          if (replay.kind === "prior") return unchanged;
          const effect = matchingEffect(tx, input);
          if (!effect || !unsettled(effect)) return conflict("lease-lost");
          tx.run(
            sql`UPDATE effect SET status='escalated' WHERE p='work' AND reservation=${input.reservationId}`,
          );
          saveReplay(tx, identity, "work", opId, { state: "escalated" });
          return changed;
        },
        { retryKey: identity.key },
      );
    },
  };
}
