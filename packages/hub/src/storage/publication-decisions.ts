import type {
  PublicationDecideRequest,
  PublicationPreview,
  PublicationShowReply,
  RequestRecordedReply,
  WorkPublicationApprovedEvent,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow, parseStoredJson } from "./records.ts";
import {
  checkReplay,
  conflict,
  instanceGenerationMatches,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import { blockingControls } from "./work.ts";

type Intent = PublicationDecideRequest["payload"];
type Receipt = Pick<
  RequestRecordedReply["payload"],
  "requestId" | "requestRevision" | "recordedAtMs" | "state"
>;

interface PublicationDecision {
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

interface Attempt {
  readonly attempt_no: bigint;
  readonly proposal: string | null;
  readonly terminal: string | null;
  readonly generation: bigint;
  readonly host_id: string;
  readonly boot: string;
  readonly target: string;
}

function newest(tx: Queries, workId: string): Attempt | undefined {
  return first(
    tx,
    sql`SELECT a.attempt_no,a.proposal,a.terminal,a.generation,a.host_id,a.boot,w.target
    FROM attempt AS a JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
    WHERE a.p='work' AND a.work_id=${workId} ORDER BY a.attempt_no DESC LIMIT 1`,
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

function isolationVerified(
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

function liveDecision(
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

function approvalGrantCurrent(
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
  input: { readonly nowMs: number; readonly authorityGeneration: number },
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
  return approvalGrantCurrent(tx, decision, input.nowMs);
}

interface DecisionInput {
  readonly intent: Intent;
  readonly id: string;
  readonly access: ViewerAccess;
  readonly generation: number;
  readonly nowMs: number;
  readonly computer: boolean;
  readonly verifiedHosts: readonly string[];
  /** Runs while the same coordinator holds the directory and work locks. */
  readonly verify: () => boolean;
}

function currentProposal(tx: Queries, input: DecisionInput) {
  const {
    intent: { workId, attempt, digest },
    generation,
    verifiedHosts,
  } = input;
  const held = newest(tx, workId);
  const proposal = proposalRecord(held?.proposal ?? null);
  const preview = proposal?.publicationPreview;
  if (
    !held ||
    Number(held.attempt_no) !== attempt ||
    held.terminal !== null ||
    Number(held.generation) !== generation ||
    preview?.digest !== digest ||
    !proposal?.approvalId
  )
    return conflict("stale-revision");
  if (publicationStarted(tx, workId, attempt))
    return conflict("already-consumed");
  if (!isolationVerified(tx, held.host_id, verifiedHosts))
    return refuse("effect-forbidden");
  return {
    ok: true,
    held,
    proposal,
    preview,
    approvalId: proposal.approvalId,
  } as const;
}

function mayDecide(
  tx: Queries,
  input: DecisionInput,
  current: Extract<ReturnType<typeof currentProposal>, { ok: true }>,
) {
  const {
    intent: { action, workId, protectedFilesRead },
    computer,
    nowMs,
    generation,
  } = input;
  const { held, proposal, preview } = current;
  const priorDecision = proposal.decision;
  const live =
    liveDecision(priorDecision, nowMs, generation) &&
    approvalGrantCurrent(tx, priorDecision, nowMs);
  if (action === "withdraw" && !live) return conflict("stale-revision");
  if (
    action === "approve" &&
    blockingControls(tx, workId, held.target, nowMs).length
  )
    return refuse("work-held");
  if (
    action === "approve" &&
    preview.protectedFiles.length &&
    (!computer || !protectedFilesRead)
  )
    return refuse("effect-forbidden");

  return { ok: true, priorDecision, live } as const;
}

function decide(
  tx: Queries,
  opId: string,
  input: DecisionInput,
  identity: ReturnType<typeof replayIdentity>,
) {
  const { intent, access, nowMs, generation } = input;
  const { workId, attempt, digest, action } = intent;
  if (
    !input.verify() ||
    access.grantExpiresAtMs <= nowMs ||
    !instanceGenerationMatches(tx, generation)
  )
    return refuse("grant-stale");
  const prior = checkReplay(tx, identity, "work");
  if (prior.kind === "conflict") return conflict("key-reused");
  if (prior.kind === "prior")
    return { ...unchanged, value: prior.outcome as Receipt };

  const current = currentProposal(tx, input);
  if (!current.ok) return current;
  const { held, proposal, approvalId } = current;
  const admission = mayDecide(tx, input, current);
  if (!admission.ok) return admission;
  const { priorDecision, live } = admission;
  const decision: PublicationDecision =
    action === "approve" && live && priorDecision
      ? priorDecision
      : {
          id: crypto.randomUUID(),
          actor: access.principalId,
          grantRevision: access.grantRevision,
          generation,
          recordedAtMs: nowMs,
          expiresAtMs: Math.min(nowMs + 3_600_000, access.grantExpiresAtMs),
          state: action === "approve" ? "approved" : "withdrawn",
        };
  if (decision !== priorDecision) {
    tx.run(sql`UPDATE attempt SET proposal=${canonicalJson({ ...proposal, decision })}
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
    if (decision.state === "approved")
      enqueueApproval(
        tx,
        held,
        { workId, attempt, digest, approvalId },
        decision,
      );
  }
  const value = {
    requestId: decision.id,
    requestRevision: 1,
    state: "recorded",
    recordedAtMs: decision.recordedAtMs,
  } as const;
  saveReplay(tx, identity, "work", opId, value);
  return { ...changed, value };
}

function enqueueApproval(
  tx: Queries,
  attempt: Attempt,
  payload: Omit<WorkPublicationApprovedEvent["payload"], "expiresAtMs">,
  decision: PublicationDecision,
) {
  const event: WorkPublicationApprovedEvent = {
    kind: "work.publication.approved",
    v: 1,
    id: decision.id,
    payload: { ...payload, expiresAtMs: decision.expiresAtMs },
  };
  tx.run(sql`INSERT INTO stream_delta(p,audience,stream_seq,part,revision,binding,delta)
    SELECT 'work','publication',COALESCE(MAX(stream_seq),0)+1,0,${decision.generation},
      ${attempt.host_id},${canonicalJson(event)} FROM stream_delta
    WHERE p='work' AND audience='publication' AND binding=${attempt.host_id}`);
}

function decisionStatus(
  decision: PublicationDecision | undefined,
  approved: boolean,
) {
  if (!decision) return undefined;
  const { actor, recordedAtMs, expiresAtMs } = decision;
  const state =
    decision.state === "withdrawn"
      ? "withdrawn"
      : approved
        ? "approved"
        : "expired";
  return { actor, recordedAtMs, expiresAtMs, state } as const;
}

export function publicationDecisionOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    decidePublication(request: DecisionInput) {
      const { access, intent, id, nowMs } = request;
      const identity = {
        ...replayIdentity(
          access.principalId,
          "OP-VIEW-19",
          { id, idempotencyKey: intent.idempotencyKey },
          intent,
          nowMs,
        ),
        messageId: null,
      };
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => decide(tx, opId, decidedNow(request, now), identity),
        { retryKey: identity.key },
      );
    },

    publicationStatus(
      workId: string,
      generation: number,
      verifiedHosts: readonly string[],
    ): Omit<
      PublicationShowReply["payload"],
      "grantRevision" | "grantExpiresAtMs" | "serverTimeMs"
    > {
      return readQuery(() => {
        const held = newest(read, workId);
        const proposal = proposalRecord(held?.proposal ?? null);
        const preview = proposal?.publicationPreview;
        const empty = { canApprove: false, canWithdraw: false };
        if (!held || !preview || !proposal.approvalId) return empty;
        const attempt = storedInteger(held.attempt_no, "attempt number", 1);
        const { decision } = proposal;
        const nowMs = now();
        const live =
          liveDecision(decision, nowMs, generation) &&
          approvalGrantCurrent(read, decision, nowMs);
        const open = held.terminal === null;
        const started = publicationStarted(read, workId, attempt);
        const waiting =
          open &&
          !started &&
          Number(held.generation) === generation &&
          isolationVerified(read, held.host_id, verifiedHosts);
        const shownDecision = decisionStatus(
          decision,
          started || (open && live),
        );
        return {
          ...(waiting ? { preview, attempt } : {}),
          canApprove:
            waiting &&
            !live &&
            !blockingControls(read, workId, held.target, nowMs).length,
          canWithdraw: waiting && live,
          ...(shownDecision ? { decision: shownDecision } : {}),
        };
      });
    },

    publicationEvents(
      hostId: string,
      boot: string,
      generation: number,
      after: number,
      limit: number,
    ) {
      return readQuery(() =>
        read
          .all<{ delta: string; stream_seq: bigint }>(sql`
        SELECT s.delta,s.stream_seq FROM stream_delta AS s JOIN attempt AS a ON a.p=s.p
          AND a.work_id=json_extract(s.delta,'$.payload.workId')
          AND a.attempt_no=json_extract(s.delta,'$.payload.attempt')
          AND json_extract(a.proposal,'$.decision.id')=json_extract(s.delta,'$.id')
        WHERE s.p='work' AND s.audience='publication' AND s.binding=${hostId} AND s.revision=${generation}
          AND a.boot=${boot} AND a.host_id=s.binding AND a.terminal IS NULL
          AND json_extract(s.delta,'$.payload.expiresAtMs')>${now()} AND s.stream_seq>${after}
        ORDER BY s.stream_seq LIMIT ${limit}
      `)
          .map((row) => ({
            event: parseStoredJson(row.delta) as WorkPublicationApprovedEvent,
            seq: storedInteger(
              row.stream_seq,
              "publication stream position",
              1,
            ),
          })),
      );
    },
  };
}
