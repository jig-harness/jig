import type { ForgeObservation, MergeWish } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  activeReviews,
  type PullJudgment,
  type PullReadinessFacts,
} from "../core/pull-readiness.ts";
import { forgeLoginFor } from "../core/viewer/ports.ts";
import { protectedPaths } from "../work/merge-controls.ts";
import { first, type Queries } from "./connection.ts";
import {
  currentMergeWish,
  readMergeWish,
  type StoredMergeWish,
} from "./merge-wish-rows.ts";
import { latestEvent } from "./source-events.ts";
import type { SourceTarget } from "./source-model.ts";
import { readViewer } from "./viewers.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

type End = NonNullable<MergeWish["endReason"]>;
type Branch = NonNullable<PullReadinessFacts["headBranch"]>;

interface Standing {
  readonly requestId: string;
  readonly head: string;
  readonly headAtMs: number;
  readonly branch?: Branch;
  readonly draft: boolean;
  readonly pending?: string;
  readonly end?: End;
}

function saved(db: Queries, source: SourceTarget, requestId: string) {
  const snapshot = latestEvent(
    db,
    source.partition,
    "pull-readiness",
    source.target,
  )?.body.standing as Standing | undefined;
  return snapshot?.requestId === requestId ? snapshot : undefined;
}

function pushState(db: Queries, snapshot: Standing): Standing {
  if (!snapshot.pending) return snapshot;
  const effect = first<{ status: string }>(
    db,
    sql`SELECT status FROM effect WHERE p='work' AND reservation=${snapshot.pending}`,
  );
  if (effect?.status === "possibly-sent" || effect?.status === "escalated")
    return snapshot;
  const { pending: _pending, ...rest } = snapshot;
  return effect?.status === "confirmed-applied"
    ? rest
    : { ...rest, end: "pushed-by-other" };
}

export function standingStatus(db: Queries, stored: StoredMergeWish) {
  const ref = sourceItemOf(stored.pullId);
  const snapshot =
    ref &&
    saved(
      db,
      { partition: ref.partition, target: ref.item },
      stored.wish.requestId,
    );
  return snapshot && pushState(db, snapshot);
}

interface PullFacts {
  readonly pull: Omit<ForgeObservation, "sourceRevision">;
  readonly readiness: PullReadinessFacts;
  readonly verdict: PullJudgment;
  readonly complete: boolean;
}

function endsHere(
  stored: StoredMergeWish,
  before: Standing,
  facts: PullFacts,
): End | undefined {
  const { pull, verdict, complete } = facts;
  if (pull.state === "closed" || pull.state === "merged") return "pull-closed";
  if (pull.approvalEvidence && pull.approvalEvidence.baseRef !== stored.baseRef)
    return "base-changed";
  if (verdict.reasons.includes("hold")) return "hold";
  if (pull.isDraft && !before.draft) return "made-draft";
  if (!complete) return undefined;
  return endFromCompleteRead(facts);
}

function endFromCompleteRead({
  pull,
  readiness,
  verdict,
}: PullFacts): End | undefined {
  const policy = readiness.policy?.dashboardMerge;
  if (readiness.policy && policy?.whenReady !== true) return "policy-changed";
  if (
    policy &&
    readiness.changedFiles &&
    protectedPaths({ ...policy, ...readiness.changedFiles })?.paths.length
  )
    return "protected-paths";
  if (verdict.reasons.includes("check-failed")) return "check-failed";
  if (verdict.reasons.includes("conflict")) return "conflict";
  const evidence = pull.approvalEvidence;
  if (
    evidence?.coverage === "complete" &&
    activeReviews(evidence.events).some(
      (review) =>
        review.action === "changes-requested" &&
        review.reviewerKind === "human",
    )
  )
    return "changes-requested";
  return undefined;
}

function nextHead(
  db: Queries,
  stored: StoredMergeWish,
  before: Standing,
  facts: PullFacts,
): Standing {
  const { pull, readiness } = facts;
  const head = pull.headSha;
  const branch = readiness.headBranch;
  if (!head || head === before.head) {
    if (
      branch &&
      before.branch &&
      (branch.name !== before.branch.name ||
        branch.repositoryId !== before.branch.repositoryId)
    )
      return { ...before, end: "pushed-by-other" };
    return before;
  }
  if (
    before.pending ||
    !branch ||
    !before.branch ||
    branch.name !== before.branch.name ||
    branch.repositoryId !== before.branch.repositoryId ||
    branch.repositoryId !== stored.pullId.split(":")[2]
  )
    return { ...before, end: "pushed-by-other" };
  const effect = first<{ reservation: string }>(
    db,
    sql`SELECT reservation FROM effect
      WHERE p='work' AND work_id=${stored.pullId} AND effect_kind='git.push'
        AND consumed_ms>${before.headAtMs} AND consumed_ms<=${pull.observedAtMs}
        AND json_extract(target_body,'$.repo')=${stored.repoId}
        AND json_extract(target_body,'$.branch')=${branch.name}
        AND json_extract(target_body,'$.expectedHeadSha')=${before.head}
        AND json_extract(target_body,'$.expectedNewHeadSha')=${head}
      ORDER BY consumed_ms DESC, reservation LIMIT 1`,
  );
  return effect
    ? pushState(db, {
        ...before,
        head,
        headAtMs: pull.observedAtMs,
        pending: effect.reservation,
      })
    : { ...before, end: "pushed-by-other" };
}

/** Keep the wish's transition in the same source log entry as the observation.
 * The work partition must read this before offering, reserving or consuming. */
export function standingObservation(
  db: Queries,
  source: SourceTarget,
  facts: PullFacts,
) {
  const pullId = workIdOf({ partition: source.partition, item: source.target });
  const stored = pullId ? readMergeWish(db, pullId) : undefined;
  if (
    stored?.wish.mode !== "when-ready" ||
    stored.wish.stage === "ended" ||
    stored.wish.stage === "merged"
  )
    return undefined;
  const before = standingStatus(db, stored) ?? {
    requestId: stored.wish.requestId,
    head: stored.wish.headSha,
    headAtMs: stored.wish.askedAtMs,
    ...(stored.headBranch ? { branch: stored.headBranch } : {}),
    draft: stored.initialDraft === true,
  };
  if (before.end || facts.pull.observedAtMs < stored.wish.askedAtMs)
    return before;
  const end = endsHere(stored, before, facts);
  if (end) return { ...before, end };
  const next = nextHead(db, stored, before, facts);
  return { ...next, draft: before.draft && facts.pull.isDraft !== false };
}

/** A trusted close is irreversible for this wish, even if the issue reopens. */
function standingIssueClosed(db: Queries, stored: StoredMergeWish) {
  return stored.heldBy.some((workId) => {
    if (!workId.startsWith("issue:")) return false;
    const source = sourceItemOf(workId);
    return (
      source &&
      first(
        db,
        sql`SELECT 1 FROM observation WHERE p=${source.partition} AND source='tracker'
        AND event_id=${`trusted:${source.item}`} AND observed_ms>=${stored.wish.askedAtMs}
        AND json_extract(details,'$.trust')='trusted'
        AND (json_extract(details,'$.observation.state')='closed'
          OR json_extract(details,'$.observation.closedAtMs') IS NOT NULL
          OR json_extract(details,'$.observation.workflowState') IN ('done','cancelled')) LIMIT 1`,
      )
    );
  });
}

function standingAccess(db: Queries, stored: StoredMergeWish, nowMs: number) {
  const grant = readViewer(db, stored.principalId);
  return (
    grant?.status === "active" &&
    grant.grantRevision === stored.grantRevision &&
    grant.expiresAtMs > nowMs &&
    grant.capabilities.includes("work.merge") &&
    grant.repositories.includes(stored.repoId) &&
    forgeLoginFor(grant, stored.repoId) === stored.wish.askedBy
  );
}

export function standingEnd(
  db: Queries,
  stored: StoredMergeWish,
  nowMs: number,
): End | undefined {
  return (
    standingStatus(db, stored)?.end ??
    (standingIssueClosed(db, stored)
      ? "issue-closed"
      : !standingAccess(db, stored, nowMs)
        ? "access-ended"
        : undefined)
  );
}

export function standingUntil(db: Queries, pullId: string, nowMs: number) {
  const stored = readMergeWish(db, pullId);
  if (stored?.wish.mode !== "when-ready") return undefined;
  const epoch = first<{ epoch: bigint }>(
    db,
    sql`SELECT epoch FROM recovery_position WHERE singleton=1`,
  );
  if (!epoch) return undefined;
  const wish = currentMergeWish(stored, Number(epoch.epoch), nowMs);
  if (
    !["waiting", "checking", "sending"].includes(wish.stage) ||
    standingEnd(db, stored, nowMs)
  )
    return undefined;
  return wish.endsAtMs;
}
