// Scope: deadlines for a managed pull's waits on forge evidence, checks, and
// review. The readiness read keeps the start so the deadline survives restart.
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import { headChecks, type PullReadinessFacts } from "../core/pull-readiness.ts";
import {
  awaitsReviewWitness,
  type RepairReadWait,
  type RoundDecision,
  roundReadiness,
} from "../drives/round.ts";
import type { Queries } from "./connection.ts";
import {
  failedReadinessSince,
  readinessDeadlinesAfter,
} from "./readiness-attempt.ts";
import { canonicalJson } from "./records.ts";
import { latestEvent } from "./source-events.ts";
import type { SourceItemRef, TrustedRead } from "./source-model.ts";

type Pull = Extract<TrustedRead, { kind: "forge" }>["observation"];
const WAIT_MS = 60 * 60_000;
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

export function roundWaitOfRead(
  db: Queries,
  { partition, item }: SourceItemRef,
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
): Wait | undefined {
  if (pull.state !== "open" || !pull.headSha) return undefined;
  const read = roundReadiness(
    complete ? facts : undefined,
    pull.isDraft === true,
  );
  const reason =
    read.kind === "wait"
      ? read.reason
      : read.kind === "ready" &&
          awaitsReviewWitness(facts, pull.isDraft === true)
        ? "reviewer"
        : undefined;
  if (!reason) return undefined;
  const prior = latestEvent(db, partition, PULL_READINESS, item)?.body;
  const wait =
    prior?.headSha === pull.headSha
      ? (prior.roundWait as Wait | undefined)
      : undefined;
  // An incomplete page of checks or comments cannot prove the known wait
  // ended. Keep its start until a sufficient read shows a change.
  if (reason === "evidence" && wait && wait.reason !== "evidence") return wait;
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
): RoundDecision {
  if (decision.kind !== "wait") return decision;
  const { reason } = decision;
  if (reason !== "checks" && reason !== "reviewer" && reason !== "evidence")
    return decision;
  const read = latestEvent(db, ref.partition, PULL_READINESS, ref.item)?.body;
  const wait =
    read?.headSha === headSha
      ? (read.roundWait as Wait | undefined)
      : undefined;
  if (wait && (reason === "evidence" || wait.reason === reason))
    return handoff(decision, wait.reason, wait.since, nowMs);
  const since =
    reason === "evidence" ? failedReadinessSince(db, ref, headSha) : undefined;
  return since === undefined
    ? decision
    : handoff(decision, reason, since, nowMs);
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
