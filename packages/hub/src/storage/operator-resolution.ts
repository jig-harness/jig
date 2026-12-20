// The local operator attests to external evidence. Storage checks its shape
// and binds it to the escalation before releasing any target.
import {
  type AdminEffectResolveCommand,
  isAdminEffectResolveCommand,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { changed, type Queries, readQuery, unchanged } from "./connection.ts";
import { storedEffect } from "./effects.ts";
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
  typeof v === "string" && v.length <= 512 && !!v.trim();
const subject = (v: unknown) =>
  typeof v === "string" && /^[A-Za-z0-9._:/-]{1,128}$/.test(v);

function validDecision(input: OperatorDecision, nowMs: number) {
  const {
    reservationId,
    invocationId,
    operatorId,
    reason,
    externalCheckSummary,
    idempotencyKey = reservationId,
  } = input;
  if (!detail(reason) || !detail(externalCheckSummary)) return false;
  if (
    input.decision === "absent" &&
    (!detail(input.senderExclusionProof) ||
      !detail(input.destinationExclusionProof))
  )
    return false;
  // No invocation exists before consumption. Only a local absence decision
  // with both exclusion proofs can name the reservation alone.
  if (invocationId === undefined)
    return (
      input.decision === "absent" &&
      typeof reservationId === "string" &&
      /^[a-f0-9]{32}$/.test(reservationId) &&
      subject(operatorId) &&
      subject(idempotencyKey) &&
      Object.keys(input).every((key) =>
        [
          "decision",
          "reservationId",
          "operatorId",
          "idempotencyKey",
          "reason",
          "externalCheckSummary",
          "senderExclusionProof",
          "destinationExclusionProof",
        ].includes(key),
      )
    );
  return (
    isAdminEffectResolveCommand({
      kind: "admin.effect.resolve",
      v: 1,
      id: reservationId,
      payload: {
        ...input,
        idempotencyKey,
        resolution: "operator-resolved",
        resolvedAtMs: nowMs,
      },
    }) &&
    (input.decision !== "applied" ||
      (detail(input.appliedEvidence.targetRef) &&
        input.appliedEvidence.observedAtMs <= nowMs))
  );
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
        json_extract(e.evidence,'$.escalationCause') AS cause,e.effect_kind AS effectKind,e.work_id AS workId,e.target_body AS target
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
              input.appliedEvidence.proofKind !==
                proofKinds[effect.effect_kind])
          )
            return conflict("reconciliation-proof-invalid");
          const evidence = canonicalJson({ ...input, resolvedAtMs: nowMs });
          tx.run(sql`UPDATE effect SET status='operator-resolved', evidence=json_set(evidence,'$.operatorDecision',json(${evidence})) || ''
 WHERE p='work' AND reservation=${reservationId}`);
          tx.run(
            sql`DELETE FROM exclusive_target WHERE p='work' AND reservation=${reservationId}`,
          );
          tx.run(
            sql`UPDATE work_order SET evaluation=evaluation+1 WHERE p='work' AND work_id=${effect.work_id}`,
          );
          tx.run(
            sql`UPDATE offer SET status='invalidated' WHERE p='work' AND work_id=${effect.work_id} AND status='pending'`,
          );
          saveReplay(tx, identity, "work", opId, { state });
          return { ...changed, state };
        },
        { retryKey: identity.key },
      );
    },
  };
}
