// Scope: the proposal and approval records shared by the work view and effect admission.
import type { PublicationPreview } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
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
  readonly publicationPreview?: PublicationPreview;
  readonly decision?: PublicationDecision;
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

/** A reservation can still be stopped. Consumption puts the push beyond recall. */
export function publicationStarted(
  tx: Queries,
  workId: string,
  attempt: number,
) {
  return !!first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId}
    AND attempt_no=${attempt} AND effect_kind='git.push' AND consumed_ms IS NOT NULL LIMIT 1`,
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

/** Grant revocation and approval withdrawal serialize with push consumption. */
export function publicationAllowsPush(
  tx: Queries,
  proposal: string | null,
  target: {
    readonly publicationDecisionId?: string;
    readonly expectedNewHeadSha: string;
  },
  input: {
    readonly hostId: string;
    readonly nowMs: number;
    readonly authorityGeneration: number;
  },
  verifiedHosts: readonly string[],
): boolean {
  if (!target.publicationDecisionId) return true; // Local approval or approval disabled.
  const stored = proposalRecord(proposal);
  const decision = stored?.decision;
  if (
    !liveDecision(decision, input.nowMs, input.authorityGeneration) ||
    decision.id !== target.publicationDecisionId ||
    stored?.publicationPreview?.commit !== target.expectedNewHeadSha
  )
    return false;
  return (
    isolationVerified(tx, input.hostId, verifiedHosts) &&
    approvalGrantCurrent(tx, decision, input.nowMs)
  );
}
