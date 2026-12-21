import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { decidedNow } from "./records.ts";
import { retrySlotObstacle } from "./retry.ts";
import type { HeldSources } from "./source-bindings.ts";
import {
  checkWorkReplay,
  conflict,
  grantStale,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import { type ClaimEvidence, decideWorkClaim, type WorkClaim } from "./work.ts";

export interface KeyedWorkClaim extends WorkClaim, ClaimEvidence, KeyedRequest {
  readonly authorityGeneration: number;
}

export interface WorkClaimReceipt {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly leaseExpiresAtMs: number;
  readonly evidenceRevision: number;
  readonly evaluationGeneration: number;
  readonly grantedAtMs: number;
}

function decodeReceipt(value: unknown): WorkClaimReceipt {
  if (typeof value !== "object" || !value)
    throw new HubStorageError(
      "invalid-database",
      "invalid claim replay receipt",
    );
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== 7 ||
    !isIdentifier(record.workId) ||
    !isIdentifier(record.leaseId)
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid claim replay receipt",
    );
  return {
    workId: record.workId,
    leaseId: record.leaseId,
    attempt: storedInteger(record.attempt, "replayed attempt", 1),
    leaseExpiresAtMs: storedInteger(
      record.leaseExpiresAtMs,
      "replayed lease expiry",
    ),
    evidenceRevision: storedInteger(
      record.evidenceRevision,
      "replayed evidence revision",
      1,
    ),
    evaluationGeneration: storedInteger(
      record.evaluationGeneration,
      "replayed evaluation",
      1,
    ),
    grantedAtMs: storedInteger(record.grantedAtMs, "replayed grant time"),
  };
}

function replayClaim(tx: Queries, input: KeyedWorkClaim, outcome: unknown) {
  const value = decodeReceipt(outcome);
  const attempt = first<{
    boot: string;
    host_id: string;
    expires_ms: bigint;
    proposal: string | null;
    terminal: string | null;
  }>(
    tx,
    sql`
    SELECT boot,host_id,expires_ms,proposal,terminal FROM attempt
    WHERE p='work' AND work_id=${value.workId} AND attempt_no=${value.attempt} AND lease_id=${value.leaseId}`,
  );
  if (!attempt || attempt.terminal !== null) return conflict("attempt-closed");
  if (attempt.host_id !== input.hostId || attempt.boot !== input.boot)
    return grantStale;
  const expiresAtMs = storedInteger(attempt.expires_ms, "stored lease expiry");
  if (Math.min(value.leaseExpiresAtMs, expiresAtMs) > input.nowMs)
    return { ...unchanged, value };
  if (expiresAtMs > input.nowMs || attempt.proposal !== null)
    return conflict("lease-expired");

  const { workId, attempt: attemptNo } = value;
  const effect = first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attemptNo} LIMIT 1`,
  );
  if (effect) return conflict("lease-expired");

  // No effect was reserved, so nothing can have been handed over.
  tx.run(sql`UPDATE attempt SET terminal='released:refused-before-launch'
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attemptNo}`);
  tx.run(sql`DELETE FROM exclusive_target
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attemptNo}`);
  return { ...changed, value: null };
}

export function claimOperations(
  mutate: RecoveryMutation,
  now: () => number,
  held: HeldSources,
) {
  return {
    async claimWork(request: KeyedWorkClaim) {
      const {
        workId,
        offerId,
        grantRevision,
        authorityGeneration,
        expectedEvidenceRevision,
        evaluationGeneration,
        leaseId,
        expiresAtMs,
      } = request;
      [workId, offerId, leaseId].forEach(identifier);
      safeInteger(authorityGeneration, "claim authority generation", 1);
      safeInteger(expectedEvidenceRevision, "claim evidence revision", 1);
      safeInteger(evaluationGeneration, "claim evaluation generation", 1);
      safeInteger(expiresAtMs, "claim lease expiry");
      const receivedAtMs = safeInteger(request.nowMs, "claim time");
      const identity = replayIdentity(
        request.hostId,
        "OP-HOST-04",
        request,
        {
          workId,
          offerId,
          expectedEvidenceRevision,
          evaluationGeneration,
          grantRevision,
        },
        receivedAtMs,
      );
      const decision = await mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const input = decidedNow(request, now);
          const { nowMs } = input;
          const checked = checkWorkReplay(tx, input, identity, "start");
          if (!checked.ok) return checked;
          if (checked.replay.kind === "prior")
            return replayClaim(tx, input, checked.replay.outcome);
          if (expiresAtMs <= nowMs) return refuse("lease-unavailable");
          if (retrySlotObstacle(tx, workId)) return refuse("work-unavailable");
          const decided = decideWorkClaim(tx, input, held);
          if (!decided.ok) return decided;
          const value: WorkClaimReceipt = {
            workId,
            attempt: decided.attempt,
            leaseId,
            leaseExpiresAtMs: expiresAtMs,
            evidenceRevision: expectedEvidenceRevision,
            evaluationGeneration,
            grantedAtMs: nowMs,
          };
          tx.run(sql`INSERT INTO attempt_recovery(p,work_id,attempt_no,offer_id,grant_rev)
          VALUES ('work',${workId},${value.attempt},${offerId},${grantRevision})`);
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, value };
        },
        { retryKey: identity.key },
      );
      // Reply with the refusal only after the closure is durable.
      if (!decision.ok) return decision;
      if (decision.value === null) return conflict("lease-expired");
      return { ...decision, value: decision.value };
    },
  };
}
