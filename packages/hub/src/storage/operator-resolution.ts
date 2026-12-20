// Scope: what the owner sees of an effect, and the owner's decision on one that
// nothing else settles (`admin.effect.resolve`). Only the server's own
// administration reaches this. It records a decision and frees the targets; it
// never makes the effect.
import type { EffectKind, EffectTarget } from "@jig/protocol/contract";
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
import { storedEffect } from "./effects.ts";
import { evidenceObject, purgedThrough } from "./evidence.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { parseStoredJson } from "./records.ts";
import { conflict } from "./replay.ts";
import { releaseSettledEffect } from "./settlement.ts";

/** What the owner verified, in the owner's words. */
interface Verified {
  /** What the owner looked at, and what it showed. */
  readonly externalCheckSummary: string;
}
export type OperatorDecision = {
  readonly reservationId: string;
  readonly invocationId: string;
  readonly operatorId: string;
} & (
  | (Verified & {
      readonly decision: "applied";
      /** The commit, the pull request's number, or how the worker ended. */
      readonly targetRef: string;
    })
  | (Verified & {
      readonly decision: "absent";
      /** Why nothing can still send it. */
      readonly senderExclusionProof: string;
      /** Why it can no longer arrive. */
      readonly destinationExclusionProof: string;
    })
);

const PROOF_KIND = {
  launch: "runtime-exit",
  "git.push": "commit-sha",
  "forge.write": "forge-record-id",
  "tracker.write": "tracker-revision",
  "pr.merge": "merge-sha",
} as const satisfies Record<EffectKind, string>;

const stated = (value: string) =>
  value.isWellFormed() && !!value.trim() && value.length <= 512;

/** Whether the owner names what this very effect would have made. */
function namesOutcome(kind: EffectKind, target: EffectTarget, named: string) {
  switch (kind) {
    case "git.push":
      return (
        "expectedNewHeadSha" in target && named === target.expectedNewHeadSha
      );
    case "forge.write":
      return /^[1-9]\d{0,14}$/.test(named);
    // The Hub admits neither from a host, and cannot check what is named here.
    case "pr.merge":
    case "tracker.write":
      return false;
    case "launch":
      return stated(named) && named.length <= 256;
  }
}

type Effect = NonNullable<ReturnType<typeof storedEffect>>;

function decides(effect: Effect, input: OperatorDecision): boolean {
  if (
    effect.status !== "escalated" ||
    effect.invocation !== input.invocationId ||
    !stated(input.externalCheckSummary)
  )
    return false;
  const target = parseStoredJson(effect.target_body) as EffectTarget;
  if (input.decision === "applied")
    return namesOutcome(effect.effect_kind, target, input.targetRef);
  // A launch may have run, so it ends and is never taken back.
  return (
    effect.effect_kind !== "launch" &&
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
    targetRef: __,
    ...input
  }: OperatorDecision & {
    targetRef?: string;
  },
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
        target: parseStoredJson(effect.target_body),
        workId: effect.work_id,
        attempt: Number(effect.attempt_no),
        hostId: effect.host_id,
        handedOverAtMs:
          effect.consumed_ms === null ? null : Number(effect.consumed_ms),
        ...(reason === undefined ? {} : { reason }),
        ...(summary === undefined ? {} : { summary }),
        ...(operatorDecision === undefined ? {} : { operatorDecision }),
      };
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
          if (!decides(effect, input))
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
                        proofKind: PROOF_KIND[effect.effect_kind],
                        targetRef: input.targetRef,
                        observedAtMs: resolvedAtMs,
                      },
                    }
                  : {}),
              },
            },
          );
          return changed;
        },
        { evidence: () => words },
      );
    },
  };
}
