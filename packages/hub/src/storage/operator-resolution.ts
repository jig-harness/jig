// The local operator attests to external evidence. Storage checks its shape
// and binds it to the escalation before releasing any target. The operator's
// free text is sensitive evidence kept apart from the permanent log.
import {
  type AdminEffectResolveCommand,
  isAdminEffectResolveCommand,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { storedEffect } from "./effects.ts";
import { effectEvidenceObject, purgedThrough } from "./evidence.ts";
import { canonicalJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { checkReplay, conflict, replayIdentity, saveReplay } from "./replay.ts";

type Payload = AdminEffectResolveCommand["payload"];
type Fields = "resolution" | "resolvedAtMs" | "idempotencyKey";
export type OperatorDecision = (
  | Omit<Extract<Payload, { decision: "applied" }>, Fields>
  | (Omit<Extract<Payload, { decision: "absent" }>, Fields | "invocationId"> & {
      invocationId?: string;
    })
) & { idempotencyKey?: string };

const proofKinds = {
  launch: "runtime-exit",
  "git.push": "commit-sha",
  "forge.write": "forge-record-id",
  "tracker.write": "tracker-revision",
  "pr.merge": "merge-sha",
};
const detail = (v: unknown) =>
  typeof v === "string" && v.length <= 512 && v.isWellFormed() && !!v.trim();

function validDecision(input: OperatorDecision, nowMs: number) {
  const idempotencyKey = input.idempotencyKey ?? input.reservationId;
  if (!detail(input.reason) || !detail(input.externalCheckSummary))
    return false;
  if (
    input.decision === "absent" &&
    (!detail(input.senderExclusionProof) ||
      !detail(input.destinationExclusionProof))
  )
    return false;
  if (
    input.decision === "applied" &&
    (!detail(input.appliedEvidence.targetRef) ||
      input.appliedEvidence.observedAtMs > nowMs)
  )
    return false;
  return isAdminEffectResolveCommand({
    kind: "admin.effect.resolve",
    v: 1,
    id: input.reservationId,
    payload: {
      ...input,
      idempotencyKey,
      resolution: "operator-resolved",
      resolvedAtMs: nowMs,
    },
  });
}
export function operatorOperations(
  mutate: RecoveryMutation,
  db: Queries,
  now: () => number,
) {
  return {
    escalatedEffects() {
      return readQuery(() =>
        db.all<{
          reservationId: string;
          invocationId: string | null;
          hostId: string;
          cause: string | null;
          effectKind: string;
          workId: string;
          target: string;
        }>(sql`SELECT e.reservation AS reservationId,e.invocation AS invocationId,a.host_id AS hostId,
        e.escalation_cause AS cause,e.effect_kind AS effectKind,e.work_id AS workId,e.target_body AS target
        FROM effect e JOIN attempt a USING(p,work_id,attempt_no)
        WHERE e.p='work' AND e.status='escalated' ORDER BY e.reservation`),
      );
    },
    async resolveEffect(input: OperatorDecision) {
      const nowMs = now();
      if (!validDecision(input, nowMs))
        return conflict("reconciliation-proof-invalid");
      const {
        reservationId,
        invocationId,
        operatorId,
        idempotencyKey = reservationId,
      } = input;
      const identity = replayIdentity(
        operatorId,
        "admin.effect.resolve",
        { id: idempotencyKey },
        input,
        nowMs,
      );
      const state = "operator-resolved" as const;
      const objectId = effectEvidenceObject(reservationId);
      let stored:
        | { revision: number; digest: string; bytes: Uint8Array }
        | undefined;
      return mutate(
        "work",
        [],
        (tx, opId) => {
          const prior = checkReplay(tx, identity, "work");
          if (prior.kind === "conflict") return conflict("key-reused");
          if (prior.kind === "prior") return { ...unchanged, state };
          const effect = storedEffect(tx, reservationId);
          if (
            effect?.status !== "escalated" ||
            effect.invocation !== (invocationId ?? null) ||
            (input.decision === "applied" &&
              (input.appliedEvidence.proofKind !==
                proofKinds[effect.effect_kind] ||
                effect.consumed_ms === null ||
                input.appliedEvidence.observedAtMs <
                  Number(effect.consumed_ms)))
          )
            return conflict("reconciliation-proof-invalid");
          const bytes = new TextEncoder().encode(
            canonicalJson({ ...input, resolvedAtMs: nowMs }),
          );
          const digest = digestBytes(bytes);
          const latest = first<{ revision: bigint }>(
            tx,
            sql`SELECT revision FROM effect_evidence WHERE p='work' AND reservation=${reservationId}
              ORDER BY revision DESC LIMIT 1`,
          );
          const revision =
            Math.max(
              Number(latest?.revision ?? 0n),
              purgedThrough(tx, objectId),
            ) + 1;
          tx.run(
            sql`INSERT INTO effect_evidence VALUES ('work',${reservationId},${revision},${digest})`,
          );
          const binding = canonicalJson({
            decision: input.decision,
            operatorId,
            resolvedAtMs: nowMs,
            evidenceRevision: revision,
            evidenceDigest: digest,
            ...(invocationId === undefined ? {} : { invocationId }),
            ...(input.decision === "applied"
              ? {
                  proofKind: input.appliedEvidence.proofKind,
                  observedAtMs: input.appliedEvidence.observedAtMs,
                }
              : {}),
          });
          tx.run(sql`UPDATE effect SET status='operator-resolved',
            evidence=json_set(evidence,'$.operatorDecision',json(${binding})) || ''
            WHERE p='work' AND reservation=${reservationId}`);
          // The resolved effect still holds its target for the attempt.
          tx.run(
            sql`UPDATE exclusive_target SET reservation=NULL WHERE p='work'
              AND reservation=${reservationId} AND work_id=${effect.work_id}
              AND attempt_no=${effect.attempt_no}`,
          );
          tx.run(
            sql`UPDATE work_order SET evaluation=evaluation+1 WHERE p='work' AND work_id=${effect.work_id}`,
          );
          tx.run(
            sql`UPDATE offer SET status='invalidated' WHERE p='work' AND work_id=${effect.work_id} AND status='pending'`,
          );
          saveReplay(tx, identity, "work", opId, { state });
          stored = { revision, digest, bytes };
          return { ...changed, state };
        },
        {
          retryKey: identity.key,
          evidence: () =>
            stored === undefined ? undefined : { objectId, ...stored },
        },
      );
    },
  };
}
