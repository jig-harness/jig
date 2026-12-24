// Scope: deadlines for a managed pull's waits on forge evidence, checks, and
// review. The readiness read keeps the start so the deadline survives restart.
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import { headChecks, type PullReadinessFacts } from "../core/pull-readiness.ts";
import {
  awaitsReviewWitness,
  outstandingRoundWork,
  type RepairReadWait,
  reviewEvidenceAt,
  type RoundDecision,
  type RoundWait,
  REPAIR_READ_BOUND_MS,
  roundReadiness,
} from "../drives/round.ts";
import type { Queries } from "./connection.ts";
import { answeredPoints } from "./publication.ts";
import {
  failedReadinessSince,
  readinessDeadlinesAfter,
} from "./readiness-attempt.ts";
import { canonicalJson } from "./records.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { SourceItemRef, TrustedRead } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";

type Pull = Extract<TrustedRead, { kind: "forge" }>["observation"];
const WAIT_MS = REPAIR_READ_BOUND_MS;
const REPAIR_PLACE_WAIT = "repair-place-wait";
export const PULL_READINESS = "pull-readiness";

interface Wait {
  readonly reason: RepairReadWait;
  readonly since: number;
  readonly evidence: string;
}

/** Repeated reads of the same state and changes to check order are no progress.
 * Keep the runs and review points that can change the next round. */
function evidenceOf(pull: Pull, facts: PullReadinessFacts, complete: boolean) {
  const head = headChecks(facts);
  const checks = new Set([
    ...(head?.required ?? []),
    ...(head?.reviewers ?? []),
  ]);
  const evidence = canonicalJson([
    complete,
    pull.approvalEvidence?.baseRef ?? null,
    facts.mergeable,
    facts.threadsComplete,
    facts.reviewedHead,
    facts.reviewerWitnessComplete ?? null,
    facts.policy?.reviewerApp ?? null,
    facts.policy?.reviewerPattern ?? null,
    facts.policy?.reviewWitness ?? null,
    [...(head?.missing ?? [])].sort(),
    [...checks]
      .map(({ id, name, app, status, startedAtMs, reviewSkipped }) =>
        canonicalJson([id, name, app, status, startedAtMs, reviewSkipped]),
      )
      .sort(),
    facts.points?.map((point) => canonicalJson(point)).sort() ?? null,
    facts.reviewPermissionPoints
      ?.map(({ id, revision }) => canonicalJson([id, revision]))
      .sort() ?? null,
  ]);
  return createHash("sha256").update(evidence).digest("hex");
}

function reasonOfRead(
  db: Queries,
  ref: SourceItemRef,
  readiness: PullReadinessFacts | undefined,
  isDraft: boolean,
): RepairReadWait | undefined {
  const read = roundReadiness(readiness, isDraft);
  if (read.kind === "wait") return read.reason;
  if (read.kind === "conflict" || !awaitsReviewWitness(readiness, isDraft))
    return undefined;
  const workId = workIdOf(ref);
  if (!workId) return undefined;
  const { points, failed } = outstandingRoundWork(
    read,
    answeredPoints(db, workId),
  );
  return points.length || failed.length ? undefined : "reviewer";
}

export function roundWaitOfRead(
  db: Queries,
  ref: SourceItemRef,
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
): Wait | undefined {
  if (pull.state !== "open" || !pull.headSha) return undefined;
  const reason = reasonOfRead(
    db,
    ref,
    complete ? reviewEvidenceAt(facts, pull.observedAtMs) : undefined,
    pull.isDraft === true,
  );
  if (!reason) return undefined;
  const prior = latestEvent(db, ref.partition, PULL_READINESS, ref.item)?.body;
  const wait =
    prior?.headSha === pull.headSha
      ? (prior.roundWait as Wait | undefined)
      : undefined;
  // An incomplete page of checks or comments cannot prove the known wait
  // ended. Keep its start until a sufficient read shows a change.
  if (reason === "evidence" && wait) return wait;
  const evidence = evidenceOf(pull, facts, complete);
  const continues = wait?.reason === reason && wait.evidence === evidence;
  return {
    reason,
    evidence,
    since: continues ? wait.since : pull.observedAtMs,
  };
}

/** Use the latest read of this head. A brief gap between reads keeps a known
 * wait in view, and a failed fetch with no read of this head has its own clock. */
export function roundWaitHandoff(
  db: Queries,
  ref: SourceItemRef,
  headSha: string,
  decision: RoundDecision,
  nowMs: number,
): { decision: RoundDecision; since?: number } {
  if (decision.kind !== "wait") return { decision };
  const { reason } = decision;
  if (reason !== "checks" && reason !== "reviewer" && reason !== "evidence")
    return { decision };
  const read = latestEvent(db, ref.partition, PULL_READINESS, ref.item)?.body;
  const wait =
    read?.headSha === headSha
      ? (read.roundWait as Wait | undefined)
      : undefined;
  if (wait && (reason === "evidence" || wait.reason === reason))
    return {
      decision: handoff(decision, wait.reason, wait.since, nowMs),
      since: wait.since,
    };
  const since =
    reason === "evidence" ? failedReadinessSince(db, ref, headSha) : undefined;
  return since === undefined
    ? { decision }
    : { decision: handoff(decision, reason, since, nowMs), since };
}

export const observedPlaceWait = (db: Queries, ref: SourceItemRef) =>
  latestEvent(db, ref.partition, REPAIR_PLACE_WAIT, ref.item);

/** Retain the first observation of this round wait across newer forge reads
 * and restarts. A different decision ends the old wait. */
export function recordPlaceWait(
  db: Queries,
  ref: SourceItemRef,
  reason: RoundWait | null,
  nowMs: number,
): boolean {
  const prior = observedPlaceWait(db, ref);
  if ((prior?.body.reason ?? null) === reason) return false;
  if (reason !== null)
    appendEvent(db, {
      partition: ref.partition,
      family: REPAIR_PLACE_WAIT,
      entity: ref.item,
      binding: ref.item,
      occurredAtMs: nowMs,
      body: { reason },
    });
  if (prior)
    db.run(sql`DELETE FROM event_record WHERE p=${ref.partition}
      AND family=${REPAIR_PLACE_WAIT} AND entity=${ref.item}
      AND revision<=${prior.revision}`);

  return true;
}

function handoff(
  decision: RoundDecision,
  waitingFor: RepairReadWait,
  since: number,
  nowMs: number,
): RoundDecision {
  const deadlineAtMs = since + WAIT_MS;
  return nowMs >= deadlineAtMs
    ? { kind: "person", reason: "wait-expired", waitingFor, deadlineAtMs }
    : decision;
}

/** Read the deadlines for Work and Inbox to wake without another forge read. */
export function repairWaitDeadlinesAfter(fromMs: number) {
  const since = sql`json_extract(e.body,'$.roundWait.since')`;
  return sql`
    SELECT i.p AS partition,i.item,${since}+${WAIT_MS} AS at
    FROM partition_head AS h
    CROSS JOIN source_item AS i ON i.p=h.p AND i.source_state='open' AND i.source_kind='pull'
    JOIN event_record AS e ON e.p=i.p AND e.family=${PULL_READINESS} AND e.entity=i.item
    WHERE h.p>='repo:' AND h.p<'repo;' AND ${since}>${fromMs - WAIT_MS}
      AND i.head_sha=json_extract(e.body,'$.headSha')
      AND e.revision=(SELECT max(r.revision) FROM event_record AS r
        WHERE r.p=e.p AND r.family=e.family AND r.entity=e.entity)
    UNION ALL ${readinessDeadlinesAfter(fromMs, WAIT_MS)}
  `;
}
