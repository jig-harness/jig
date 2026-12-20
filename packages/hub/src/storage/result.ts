import type { WorkResultRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow } from "./records.ts";
import {
  checkReplay,
  conflict,
  grantStale,
  instanceGenerationMatches,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";

export type WorkResult = WorkResultRequest["payload"];

export interface HostWorkResult extends KeyedRequest {
  readonly hostId: string;
  readonly authorityGeneration: number;
  readonly nowMs: number;
  readonly result: WorkResult;
}

export interface WorkResultReceipt {
  readonly workId: string;
  readonly attempt: number;
  readonly resultKind: WorkResult["resultKind"];
  readonly attemptClosed: boolean;
  readonly recordedAtMs: number;
}

interface ReportedAttempt {
  readonly host_id: string;
  readonly lease_id: string;
  readonly generation: bigint;
  readonly terminal: string | null;
  readonly target: string;
  readonly evidence_rev: bigint;
}

function replayedReceipt(value: unknown): WorkResultReceipt {
  const record = value as Partial<Record<keyof WorkResultReceipt, unknown>>;
  if (
    typeof value !== "object" ||
    value === null ||
    typeof record.workId !== "string" ||
    (record.resultKind !== "proposal" && record.resultKind !== "terminal") ||
    typeof record.attemptClosed !== "boolean"
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid result replay receipt",
    );
  return {
    workId: record.workId,
    attempt: storedInteger(record.attempt, "replayed attempt", 1),
    resultKind: record.resultKind,
    attemptClosed: record.attemptClosed,
    recordedAtMs: storedInteger(record.recordedAtMs, "replayed result time"),
  };
}

/** Keep what the host reports as it came, the tokens it used as rows. Each
 * report is an observation of its own, so a later one hides no earlier one. */
function keepReport(
  tx: Queries,
  hostId: string,
  attempt: ReportedAttempt,
  result: WorkResult,
  nowMs: number,
) {
  const { idempotencyKey: _key, leaseId: _lease, ...details } = result;
  const { workId, attempt: attemptNo, resultKind, runEvidence } = details;
  const source = canonicalJson(["host", hostId]);
  const event = canonicalJson(["result", workId, attemptNo, resultKind]);
  const prior = first<{ revision: bigint | null }>(
    tx,
    sql`SELECT max(revision) AS revision FROM observation
      WHERE p='work' AND source=${source} AND event_id=${event}`,
  );
  const revision = storedInteger(prior?.revision ?? 0, "result revision") + 1;
  tx.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,
      work_id,attempt_no,generation,host_id,run_id,parent_id,details)
    VALUES ('work',${source},${event},${revision},${attempt.target},${result.completedAtMs},${nowMs},
      ${runEvidence?.coverage ?? "unknown"},${workId},${attemptNo},${attempt.generation},${hostId},
      ${runEvidence?.runId ?? null},${runEvidence?.parentRunId ?? null},${canonicalJson(details)})`);
  for (const [ordinal, line] of (result.usage?.tokenBreakdown ?? []).entries())
    tx.run(sql`INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,stage,source_event_id,
        started_ms,ended_ms,input_tokens,output_tokens,cache_read,cache_write,reasoning)
      VALUES ('work',${source},${event},${revision},${ordinal},${line.provider},${line.model},
        ${line.stage ?? null},${line.sourceEventId ?? null},${line.startedAtMs},${line.endedAtMs},
        ${line.inputTokens},${line.outputTokens},${line.cacheReadTokens ?? null},
        ${line.cacheWriteTokens ?? null},${line.reasoningTokens ?? null})`);
}

function recordProposal(tx: Queries, result: WorkResult, nowMs: number) {
  const proposal = canonicalJson({
    version: 1,
    evidenceRevision: result.evidenceRevision,
    recordedAtMs: nowMs,
    ...("approvalId" in result && result.approvalId
      ? { approvalId: result.approvalId }
      : {}),
  });
  tx.run(sql`UPDATE attempt SET patch_digest=${result.patchDigest ?? null},proposal=${proposal}
    WHERE p='work' AND work_id=${result.workId} AND attempt_no=${result.attempt}`);
}

/** Close the attempt. An effect that may still act keeps the attempt's targets
 * until it is settled, so no other attempt can act on them meanwhile. */
function closeAttempt(
  tx: Queries,
  opId: string,
  result: WorkResult,
  nowMs: number,
) {
  const { workId, attempt, outcome } = result;
  tx.run(sql`UPDATE attempt SET terminal=${outcome}
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
  tx.run(sql`UPDATE effect SET status='abandoned'
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND status='reserved'`);
  tx.run(sql`DELETE FROM exclusive_target WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
    AND NOT EXISTS (SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND status IN ('possibly-started','running','possibly-sent','escalated'))`);
  tx.run(sql`UPDATE offer SET status='invalidated'
    WHERE p='work' AND work_id=${workId} AND status='pending'`);
  tx.run(sql`UPDATE work_order SET evaluation=evaluation+1,next_due=${nowMs}
    WHERE p='work' AND work_id=${workId}`);
  // Only a person can decide what follows a refusal, and a release ends the hold.
  if (outcome === "refused")
    tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
      VALUES ('work',${`refused:${opId}`},${workId},'hold','hub',1,'{}')`);
}

function checkResult({ result }: HostWorkResult) {
  identifier(result.workId);
  identifier(result.leaseId);
  safeInteger(result.attempt, "reported attempt", 1);
  safeInteger(result.evidenceRevision, "reported evidence revision", 1);
  if (
    result.usage?.tokenBreakdown.some(
      ({ startedAtMs, endedAtMs }) => endedAtMs < startedAtMs,
    )
  )
    throw new HubStorageError("invalid-input", "a token line ends too early");
}

export function resultOperations(mutate: RecoveryMutation, now: () => number) {
  return {
    /**
     * Record what a host reports of its attempt. The host may have restarted,
     * lost its lease or been stopped since: the report is still kept, and a
     * closed attempt stays as it was closed. Only a report on other evidence
     * than its open attempt was claimed on is refused and not kept. Recording a
     * proposal permits nothing by itself, because every effect checks the
     * lease, the evidence and the controls again.
     */
    recordWorkResult(request: HostWorkResult) {
      checkResult(request);
      const { hostId, result } = request;
      const { workId, attempt, leaseId, resultKind } = result;
      const { idempotencyKey, ...payload } = result;
      const identity = replayIdentity(
        hostId,
        "OP-HOST-07",
        { id: request.id, idempotencyKey },
        payload,
        safeInteger(request.nowMs, "result time"),
      );
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const { nowMs, authorityGeneration } = decidedNow(request, now);
          if (!instanceGenerationMatches(tx, authorityGeneration))
            return grantStale;
          const replay = checkReplay(tx, identity, "work");
          if (replay.kind === "conflict") return conflict("key-reused");
          if (replay.kind === "prior")
            return { ...unchanged, value: replayedReceipt(replay.outcome) };
          const stored = first<ReportedAttempt>(
            tx,
            sql`SELECT a.host_id,a.lease_id,a.generation,a.terminal,w.target,w.evidence_rev FROM attempt AS a
              JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
              WHERE a.p='work' AND a.work_id=${workId} AND a.attempt_no=${attempt}`,
          );
          if (!stored) return refuse("not-found");
          if (stored.host_id !== hostId) return refuse("outside-scope");
          if (stored.lease_id !== leaseId) return conflict("lease-lost");
          const open = stored.terminal === null;
          // The work gets no other evidence while its attempt is open.
          if (
            open &&
            storedInteger(stored.evidence_rev, "work evidence revision", 1) !==
              result.evidenceRevision
          )
            return refuse("stale-evidence");
          keepReport(tx, hostId, stored, result, nowMs);
          if (open && resultKind === "proposal")
            recordProposal(tx, result, nowMs);
          if (open && resultKind === "terminal")
            closeAttempt(tx, opId, result, nowMs);
          const value: WorkResultReceipt = {
            workId,
            attempt,
            resultKind,
            attemptClosed: !open || resultKind === "terminal",
            recordedAtMs: nowMs,
          };
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, value };
        },
        { retryKey: identity.key },
      );
    },
  };
}
