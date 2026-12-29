import type { WorkGrantedReply } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type ClaimKeyConfig,
  type ListenerStorageConfig,
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
  withDispensable,
} from "./connection.ts";
import { recordClaimFacts, unkeptPackages } from "./claim-facts.ts";
import type { ClaimRules } from "./claim-item.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { checkDutyLease } from "./owner-leases.ts";
import { decidedNow } from "./records.ts";
import { retrySlotObstacle } from "./retry.ts";
import {
  checkWorkReplay,
  conflict,
  grantStale,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import type { HeldSources } from "./source-bindings.ts";
import {
  type ClaimEvidence,
  decideWorkClaim,
  offeredScopeRefusal,
  ownerDutyOfAttempt,
  ownerDutyOfOffer,
  type WorkClaim,
} from "./work.ts";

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
  if (Math.min(value.leaseExpiresAtMs, expiresAtMs) > input.nowMs) {
    const duty = ownerDutyOfOffer(tx, input.offerId);
    const ownership = checkDutyLease(tx, input, duty, input);
    return ownership.ok ? { ...unchanged, value } : ownership;
  }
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

function endOfferForProviderPolicy(
  tx: Queries,
  { workId, offerId, hostId, boot, grantRevision }: KeyedWorkClaim,
  reason: string,
) {
  const ended = first<{ offer_id: string }>(
    tx,
    sql`UPDATE offer SET status='declined'
      WHERE p='work' AND offer_id=${offerId} AND work_id=${workId} AND host_id=${hostId}
      AND boot=${boot} AND grant_rev=${grantRevision} AND status='pending'
      RETURNING offer_id`,
  );
  if (!ended) return refuse("work-unavailable");
  // An explicit pickup stays in the retry queue while the policy is unreadable.
  tx.run(sql`UPDATE work_order SET eligibility='' || json_set(eligibility,'$.dispatchBaseRefusal',${reason})
    WHERE p='work' AND work_id=${workId} AND evaluation=(
      SELECT evaluation FROM offer WHERE p='work' AND offer_id=${offerId}
    )`);
  return { ...changed, value: null };
}

export function claimOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
  {
    repositories = [],
    sourceInstanceClaimKeys: namesSource,
  }: ClaimKeyConfig & Pick<ListenerStorageConfig, "repositories"> = {},
  { hubDigest }: { readonly hubDigest?: string } = {},
) {
  const unkept = unkeptPackages(mutate);
  return {
    /** Called under the reply's signing fence, after the claim has committed. */
    claimOwnerLive(claim: WorkGrantedReply["payload"]) {
      const duty = ownerDutyOfAttempt(read, claim.workId, claim.attempt);
      const ownerTarget = "dutyKind" in claim.target;
      if (!duty) return !ownerTarget;
      return (
        ownerTarget &&
        checkDutyLease(
          read,
          { ...claim, boot: claim.incarnation, nowMs: now() },
          duty,
          duty,
        ).ok
      );
    },

    async claimWork(
      request: KeyedWorkClaim,
      providerRefusal?: string,
      rules?: ClaimRules,
    ) {
      const {
        workId,
        offerId,
        grantRevision,
        authorityGeneration,
        expectedEvidenceRevision,
        evaluationGeneration,
        leaseId,
        expiresAtMs,
        ownerLeaseId,
        ownerGeneration,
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
          ...(ownerLeaseId === undefined ? {} : { ownerLeaseId }),
          ...(ownerGeneration === undefined ? {} : { ownerGeneration }),
        },
        receivedAtMs,
      );
      await unkept.retire(request.hostId, request.boot);
      const decision = await withDispensable((dispensable) =>
        mutate(
          "work",
          ["directory"],
          (tx, opId) => {
            const input = decidedNow(request, now);
            const { nowMs } = input;
            const checked = checkWorkReplay(tx, input, identity, "start");
            if (!checked.ok) return checked;
            if (checked.replay.kind === "prior")
              return replayClaim(tx, input, checked.replay.outcome);
            const scope = offeredScopeRefusal(tx, input, repositories);
            if (scope) return scope;
            if (providerRefusal !== undefined) {
              const ownership = checkDutyLease(
                tx,
                input,
                ownerDutyOfOffer(tx, input.offerId),
                input,
              );
              if (!ownership.ok) return ownership;
              return endOfferForProviderPolicy(tx, input, providerRefusal);
            }
            if (expiresAtMs <= nowMs) return refuse("lease-unavailable");
            if (retrySlotObstacle(tx, workId, nowMs))
              return refuse("work-unavailable");
            const decided = decideWorkClaim(tx, input, held, namesSource);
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
            dispensable(() =>
              recordClaimFacts(
                tx,
                {
                  workId,
                  attempt: value.attempt,
                  hostId: input.hostId,
                  boot: input.boot,
                  nowMs,
                  unkept,
                },
                { hubDigest, rules },
              ),
            );
            saveReplay(tx, identity, "work", opId, value);
            return { ...changed, value };
          },
          { retryKey: identity.key },
        ),
      );
      // Reply with the refusal only after the closure is durable.
      if (!decision.ok) return decision;
      if (decision.value === null)
        return conflict(
          providerRefusal === undefined ? "lease-expired" : "work-unavailable",
        );
      return { ...decision, value: decision.value };
    },
  };
}
