// Scope: the proposal and approval records shared by the work view and effect admission.
import type { PublicationPreview } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import type { StoredQuestion } from "./questions.ts";
import { parseStoredJson } from "./records.ts";

export interface PublicationDecision {
  readonly id: string;
  readonly actor: string;
  readonly grantRevision: number;
  readonly generation: number;
  readonly recordedAtMs: number;
  readonly expiresAtMs: number;
  readonly state: "approved" | "withdrawn";
}

interface StoredProposal {
  readonly approvalId?: string;
  readonly recordedAtMs?: number;
  readonly publicationPreview?: PublicationPreview;
  readonly decision?: PublicationDecision;
  readonly roundComparisonMoved?: true;
  readonly roundConflictGone?: true;
  /** A repair round failed, and its host said nothing of why. */
  readonly gaveNoReason?: true;
  /** Failed checks that the round's agent found outside the pull request's change. */
  readonly unrelatedChecks?: readonly string[];
  /** What the attempt asked a person when it ended. */
  readonly question?: StoredQuestion;
}

export const proposalRecord = (value: string | null) =>
  value === null ? undefined : (parseStoredJson(value) as StoredProposal);

export function isolationVerified(
  tx: Queries,
  hostId: string,
  verified: readonly string[],
) {
  return (
    verified.includes(hostId) &&
    readEnrollments(tx).every(
      (host) =>
        host.status !== "active" ||
        host.role !== "dispatcher" ||
        verified.includes(host.hostId),
    )
  );
}

/** A reservation can still be stopped. The first consumed write starts publication. */
export function publicationStarted(
  tx: Queries,
  workId: string,
  attempt: number,
  decisionId?: string,
) {
  return !!first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId}
    AND attempt_no=${attempt} AND effect_kind<>'launch'
    AND NOT (work_id LIKE 'issue:%' AND effect_kind='tracker.write')
    AND consumed_ms IS NOT NULL
    AND (status<>'confirmed-absent' OR json_extract(evidence,'$.unusedAdmission') IS NOT 1)
    AND (${decisionId ?? null} IS NULL OR json_extract(target_body,'$.publicationDecisionId')=${decisionId ?? null}) LIMIT 1`,
  );
}

export function liveDecision(
  decision: PublicationDecision | undefined,
  nowMs: number,
  generation: number,
): decision is PublicationDecision {
  return (
    decision?.state === "approved" &&
    decision.expiresAtMs > nowMs &&
    decision.generation === generation
  );
}

export function approvalGrantCurrent(
  tx: Queries,
  decision: PublicationDecision,
  nowMs: number,
) {
  return (
    tx.all(sql`SELECT p FROM access_revision WHERE p IN ('directory','work')
    AND subject=${`viewer:${decision.actor}`} AND grant_rev=${decision.grantRevision}
    AND enabled=1 AND expires_ms>${nowMs}`).length === 2
  );
}

/** Grant revocation and withdrawal serialize with publication consumption. */
export function approvedPublication(
  tx: Queries,
  proposal: string | null,
  decisionId: string,
  input: {
    readonly hostId: string;
    readonly workId: string;
    readonly attempt: number;
    readonly nowMs: number;
    readonly authorityGeneration: number;
  },
  verifiedHosts: readonly string[],
): PublicationPreview | undefined {
  const stored = proposalRecord(proposal);
  const decision = stored?.decision;
  if (
    decision?.id !== decisionId ||
    decision.state !== "approved" ||
    decision.generation !== input.authorityGeneration
  )
    return undefined;
  const preview = stored?.publicationPreview;
  if (
    decision.expiresAtMs <= input.nowMs &&
    !(
      preview?.round &&
      publicationStarted(tx, input.workId, input.attempt, decisionId)
    )
  )
    return undefined;
  return isolationVerified(tx, input.hostId, verifiedHosts) &&
    approvalGrantCurrent(tx, decision, input.nowMs)
    ? preview
    : undefined;
}
