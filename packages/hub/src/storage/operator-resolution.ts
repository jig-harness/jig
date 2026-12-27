// Scope: what the owner sees of an effect, and the owner's decision on one that
// nothing else settles (`admin.effect.resolve`). Only the server's own
// administration reaches this. It records a decision and frees the targets; it
// never makes the effect.
import type { EffectTarget } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { RecoveryEvidence } from "../recovery-log/port.ts";
import {
  changed,
  first,
  identifier,
  type Queries,
  readQuery,
} from "./connection.ts";
import { type AppliedProof, provesWrite } from "./effect-outcomes.ts";
import {
  enrollmentEnded,
  opensPullRequest,
  pushedHead,
  storedEffect,
} from "./effects.ts";
import { evidenceObject } from "./evidence.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { parseStoredJson } from "./records.ts";
import { conflict } from "./replay.ts";
import { releaseSettledEffect } from "./settlement.ts";
import { reconcileLaunchRuns } from "./measurement/cycle-upkeep.ts";

/** One escalated effect, who decides it, and what they looked at. */
export interface DecidedEffect {
  readonly reservationId: string;
  /** Null for a reservation that the Hub never admitted. */
  readonly invocationId: string | null;
  readonly operatorId: string;
  /** What the owner looked at, and what it showed. */
  readonly externalCheckSummary: string;
}
export interface AbsentDecision extends DecidedEffect {
  /** Why nothing can still send it. */
  readonly senderExclusionProof: string;
  /** Why it can no longer arrive. */
  readonly destinationExclusionProof: string;
}
export type OperatorDecision =
  | (DecidedEffect & {
      readonly decision: "applied";
      /** What the Hub itself read at the destination. */
      readonly proof: AppliedProof;
    })
  | (AbsentDecision & { readonly decision: "absent" });

/** The commit or the pull request that a proof names, as the evidence of an
 * applied effect. The Hub reads no other result itself. */
function appliedEvidence(proof: AppliedProof) {
  switch (proof.kind) {
    case "git-push-applied":
      return { proofKind: "commit-sha", targetRef: proof.observedCommitSha };
    case "forge-write-applied":
      return { proofKind: "forge-record-id", targetRef: proof.forgeRecordId };
    default:
      return undefined;
  }
}

const stated = (value: string) =>
  value.isWellFormed() && !!value.trim() && value.length <= 512;

type Effect = NonNullable<ReturnType<typeof storedEffect>>;

/** A launch is no write: only its host can prove that its worker is gone. Once
 * that host was revoked it proves nothing, also when it is enrolled again, so
 * then the owner decides that too. */
function decides(
  tx: Queries,
  effect: Effect,
  input: OperatorDecision,
): boolean {
  if (
    effect.status !== "escalated" ||
    effect.invocation !== input.invocationId ||
    !stated(input.externalCheckSummary)
  )
    return false;
  if (input.decision === "applied")
    return (
      effect.invocation !== null &&
      !!appliedEvidence(input.proof) &&
      provesWrite(tx, effect, input.proof)
    );
  return (
    (effect.effect_kind !== "launch" || enrollmentEnded(tx, effect)) &&
    stated(input.senderExclusionProof) &&
    stated(input.destinationExclusionProof)
  );
}

/** The owner's words go to the independent store, from which they can be
 * removed. The log and the database keep their digest. */
function statement(
  tx: Queries,
  {
    operatorId: _,
    proof: __,
    ...input
  }: OperatorDecision & { readonly proof?: AppliedProof },
): RecoveryEvidence {
  const { reservationId, invocationId: ___, decision: ____, ...words } = input;
  const objectId = evidenceObject(reservationId);
  const last = first<{ revision: bigint }>(
    tx,
    sql`SELECT revision FROM effect_evidence WHERE p='work' AND reservation=${reservationId} ORDER BY revision DESC LIMIT 1`,
  );
  const bytes = new TextEncoder().encode(JSON.stringify(words));
  return {
    objectId,
    revision:
      Math.max(Number(last?.revision ?? 0), purgedThrough(tx, objectId)) + 1,
    digest: digestBytes(bytes),
    bytes,
  };
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value ? { ...value } : {};

export function operatorOperations(
  mutate: RecoveryMutation,
  db: Queries,
  now: () => number,
) {
  return {
    /** The effects that wait for the owner, oldest first. */
    escalatedEffects: (): readonly string[] =>
      readQuery(() =>
        db.all<{ id: string }>(
          sql`SELECT reservation AS id FROM effect WHERE p='work' AND status='escalated' ORDER BY consumed_ms,reservation`,
        ),
      ).map(({ id }) => id),

    /** One effect as the owner sees it. */
    describedEffect(reservationId: string) {
      const id = identifier(reservationId);
      const effect = readQuery(() => storedEffect(db, id));
      if (!effect) return undefined;
      const { reason, summary, operatorDecision } = record(
        parseStoredJson(effect.evidence),
      );
      return {
        reservationId: id,
        invocationId: effect.invocation,
        state: effect.status,
        effectKind: effect.effect_kind,
        target: parseStoredJson(effect.target_body) as EffectTarget,
        workId: effect.work_id,
        attempt: Number(effect.attempt_no),
        hostId: effect.host_id,
        hostRevoked: readQuery(() => enrollmentEnded(db, effect)),
        handedOverAtMs:
          effect.consumed_ms === null ? null : Number(effect.consumed_ms),
        ...(reason === undefined ? {} : { reason }),
        ...(summary === undefined ? {} : { summary }),
        ...(operatorDecision === undefined ? {} : { operatorDecision }),
      };
    },

    /** The commit that the pull request of this effect was to show. */
    commitBehind(reservationId: string): string | undefined {
      const id = identifier(reservationId);
      return readQuery(() => {
        const effect = storedEffect(db, id);
        const target =
          effect && (parseStoredJson(effect.target_body) as EffectTarget);
        return target && opensPullRequest(target)
          ? pushedHead(db, effect.work_id, target, Number(effect.attempt_no))
          : undefined;
      });
    },

    /** Record what the owner verified of an escalated effect. */
    resolveEffect(input: OperatorDecision) {
      const { reservationId, operatorId, decision } = input;
      identifier(reservationId);
      identifier(operatorId);
      let words: RecoveryEvidence | undefined;
      return mutate(
        "work",
        [],
        (tx) => {
          const effect = storedEffect(tx, reservationId);
          if (!effect) return conflict("not-found");
          if (!decides(tx, effect, input))
            return conflict("reconciliation-proof-invalid");
          const resolvedAtMs = now();
          words = statement(tx, input);
          const { revision, digest } = words;
          tx.run(
            sql`INSERT INTO effect_evidence VALUES ('work',${reservationId},${revision},${digest})`,
          );
          releaseSettledEffect(
            tx,
            {
              workId: effect.work_id,
              attempt: Number(effect.attempt_no),
              reservationId,
            },
            "operator-resolved",
            {
              ...record(parseStoredJson(effect.evidence)),
              operatorDecision: {
                decision,
                operatorId,
                resolvedAtMs,
                statement: { revision, digest },
                ...(input.decision === "applied"
                  ? {
                      appliedEvidence: {
                        ...appliedEvidence(input.proof),
                        observedAtMs: resolvedAtMs,
                      },
                    }
                  : {}),
              },
            },
          );
          if (effect.effect_kind === "launch")
            reconcileLaunchRuns(
              tx,
              effect.work_id,
              Number(effect.attempt_no),
              resolvedAtMs,
            );
          return changed;
        },
        { evidence: () => words },
      );
    },
  };
}
