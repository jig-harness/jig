import type {
  PublicationDecideRequest,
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
import {
  approvalGrantCurrent,
  isolationVerified,
  liveDecision,
  type PublicationDecision,
  publicationStarted,
  proposalRecord,
} from "./publication-record.ts";
import { currentRoundComparison, roundInputs } from "./publication-round.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow, parseStoredJson } from "./records.ts";
import {
  checkReplay,
  conflict,
  instanceGenerationMatches,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import { publicationOccurrence } from "./work-id.ts";
import { blockingControls } from "./work.ts";

type Intent = PublicationDecideRequest["payload"];
type Receipt = Pick<
  RequestRecordedReply["payload"],
  "requestId" | "requestRevision" | "recordedAtMs" | "state"
>;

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

interface DecisionInput {
  readonly intent: Intent;
  readonly id: string;
  readonly access: ViewerAccess;
  readonly generation: number;
  readonly nowMs: number;
  readonly verifiedHosts: readonly string[];
  /** Runs while the same coordinator holds the directory and work locks. */
  readonly verify: () => boolean;
}

type Proposal = NonNullable<ReturnType<typeof proposalRecord>>;

const occurrenceOf = (
  approvalId: string,
  attempt: number,
  { publicationPreview, decision }: Proposal,
): string =>
  publicationOccurrence({
    approvalId,
    attempt,
    digest: publicationPreview?.digest,
    decisionId: decision?.id,
  });

/** The approval that a decision answers. Undefined when it names another
 * result, or this one before somebody else decided. */
function answered(proposal: Proposal, intent: Intent): string | undefined {
  const { approvalId } = proposal;
  const { expectedOccurrenceId, attempt } = intent;
  return approvalId !== undefined &&
    (expectedOccurrenceId === undefined ||
      expectedOccurrenceId === occurrenceOf(approvalId, attempt, proposal))
    ? approvalId
    : undefined;
}

function currentProposal(tx: Queries, input: DecisionInput) {
  const {
    intent: { workId, attempt, digest, action },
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
    !proposal
  )
    return conflict("stale-revision");
  const approvalId = answered(proposal, input.intent);
  if (!approvalId) return conflict("stale-revision");
  if (publicationStarted(tx, workId, attempt))
    return conflict("already-consumed");
  if (
    action === "approve" &&
    preview.round &&
    !currentRoundComparison(tx, workId, preview.round)
  )
    return conflict("stale-revision");
  if (
    action === "approve" &&
    !isolationVerified(tx, held.host_id, verifiedHosts)
  )
    return refuse("effect-forbidden");
  return {
    ok: true,
    held,
    proposal,
    preview,
    approvalId,
  } as const;
}

function mayDecide(
  tx: Queries,
  input: DecisionInput,
  current: Extract<ReturnType<typeof currentProposal>, { ok: true }>,
) {
  const {
    intent: { action, workId, protectedFilesRead },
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
    !protectedFilesRead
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

function mayShowPreview(waiting: boolean, verified: boolean, live: boolean) {
  return waiting && (verified || live);
}

function noPreview(proposal: ReturnType<typeof proposalRecord>) {
  return {
    canApprove: false,
    canWithdraw: false,
    ...(proposal?.roundComparisonMoved ? { roundMoved: true } : {}),
  };
}

function roundStatus(
  read: Queries,
  workId: string,
  attempt: number,
  proposal: NonNullable<ReturnType<typeof proposalRecord>>,
  started: boolean,
) {
  const round = proposal.publicationPreview?.round;
  if (!round) return {};
  return {
    roundInputs: roundInputs(read, workId, attempt) ?? [],
    roundMoved:
      proposal.roundComparisonMoved === true ||
      (!started && !currentRoundComparison(read, workId, round)),
  };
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
        if (!held || !preview || !proposal.approvalId)
          return noPreview(proposal);
        const attempt = storedInteger(held.attempt_no, "attempt number", 1);
        const { decision } = proposal;
        const nowMs = now();
        const live =
          liveDecision(decision, nowMs, generation) &&
          approvalGrantCurrent(read, decision, nowMs);
        const open = held.terminal === null;
        const started = publicationStarted(read, workId, attempt);
        const comparison = roundStatus(
          read,
          workId,
          attempt,
          proposal,
          started,
        );
        const waiting =
          open && !started && Number(held.generation) === generation;
        const verified =
          waiting && isolationVerified(read, held.host_id, verifiedHosts);
        const shownDecision = decisionStatus(
          decision,
          started || (open && live),
        );
        return {
          ...(mayShowPreview(waiting, verified, live)
            ? {
                preview,
                attempt,
                occurrenceId: occurrenceOf(
                  proposal.approvalId,
                  attempt,
                  proposal,
                ),
              }
            : {}),
          ...comparison,
          canApprove:
            verified &&
            !comparison.roundMoved &&
            !live &&
            !blockingControls(read, workId, held.target, nowMs).length,
          canWithdraw: waiting && live,
          ...(shownDecision ? { decision: shownDecision } : {}),
        };
      });
    },

    /** The approvals for this incarnation, which the caller has checked is the
     * host's current one. The result of an issue or a pull request outlives
     * the process that claimed it, so its approval goes to whichever runs now. */
    publicationEvents(
      hostId: string,
      boot: string,
      generation: number,
      after: number,
      limit: number,
      verifiedHosts: readonly string[],
    ) {
      return readQuery(() =>
        isolationVerified(read, hostId, verifiedHosts)
          ? read
              .all<{ delta: string; stream_seq: bigint }>(sql`
        SELECT s.delta,s.stream_seq FROM stream_delta AS s JOIN attempt AS a ON a.p=s.p
          AND a.work_id=json_extract(s.delta,'$.payload.workId')
          AND a.attempt_no=json_extract(s.delta,'$.payload.attempt')
          AND json_extract(a.proposal,'$.decision.id')=json_extract(s.delta,'$.id')
        WHERE s.p='work' AND s.audience='publication' AND s.binding=${hostId} AND s.revision=${generation}
          AND (a.boot=${boot} OR a.work_id LIKE 'issue:%' OR a.work_id LIKE 'pull:%') AND a.host_id=s.binding AND a.terminal IS NULL
          AND json_extract(s.delta,'$.payload.expiresAtMs')>${now()} AND s.stream_seq>${after}
        ORDER BY s.stream_seq LIMIT ${limit}
      `)
              .map((row) => ({
                event: parseStoredJson(
                  row.delta,
                ) as WorkPublicationApprovedEvent,
                seq: storedInteger(
                  row.stream_seq,
                  "publication stream position",
                  1,
                ),
              }))
          : [],
      );
    },
  };
}
