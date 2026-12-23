// Scope: which effects a claimed attempt can still make, including the
// evidence, publisher takeover and owner lease checks before admission.
import {
  type EffectTarget,
  isGitPushTarget,
  isLaunchTarget,
  isPrMergeTarget,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { editedIssueAdmits, startWithdrawn } from "./edited-issue.ts";
import { grantContinues } from "./enrollment-records.ts";
import { isTrackerWrite } from "./followup.ts";
import {
  checkDutyLease,
  type OwnerDuty,
  type OwnerProof,
  readOwnerDuty,
} from "./owner-leases.ts";
import { madeEffect } from "./publication.ts";
import type { CheckedHost } from "./records.ts";
import { conflict, grantStale } from "./replay.ts";
import { currentAttemptEvidence } from "./work.ts";
import { keepsResult } from "./work-id.ts";

export interface EffectAttempt extends CheckedHost, OwnerProof {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly authorityGeneration: number;
  readonly expectedEvidenceRevision: number;
}

export function ownerDutyOfAttempt(
  tx: Queries,
  { workId, attempt }: Pick<EffectAttempt, "workId" | "attempt">,
) {
  const row = first<{ duty: string | null }>(
    tx,
    sql`SELECT o.payload -> '$.ownerDuty' AS duty FROM attempt_recovery AS r
      JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  return readOwnerDuty(row?.duty);
}

/** Every effect inherits the fence of the claim, even when its target carries
 * no repository or workflow. The request cannot select a different duty. */
export function checkEffectDuty(
  tx: Queries,
  input: EffectAttempt,
  target: EffectTarget,
  duty: OwnerDuty | undefined,
) {
  if (
    (isLaunchTarget(target) && (target.workflow === "owner.duty") !== !!duty) ||
    (duty && "repo" in target && target.repo.toLowerCase() !== duty.repo) ||
    (duty && isPrMergeTarget(target))
  )
    return conflict("effect-forbidden");
  const ownership = checkDutyLease(tx, input, duty, input);
  return !ownership.ok && ownership.code === "outside-scope"
    ? conflict("effect-forbidden")
    : ownership;
}

export function readyAttempt(
  db: Queries,
  input: EffectAttempt,
  target: EffectTarget,
  pickupLabels: readonly string[],
) {
  const publishing = publishes(input.workId, target);
  const attempt = first<{
    expires_ms: bigint;
    grant_rev: bigint;
    patch_digest: string | null;
    proposal: string | null;
    boot: string;
    offer_boot: string;
    duty: string | null;
  }>(
    db,
    sql`
    SELECT a.expires_ms,a.patch_digest,a.proposal,r.grant_rev,a.boot,o.boot AS offer_boot,
      o.payload -> '$.ownerDuty' AS duty FROM attempt AS a
    JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
    JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
    WHERE a.p='work' AND a.work_id=${input.workId} AND a.attempt_no=${input.attempt}
      AND a.lease_id=${input.leaseId} AND a.host_id=${input.hostId}
      AND a.generation=${input.authorityGeneration} AND a.expires_ms>${input.nowMs} AND a.terminal IS NULL`,
  );
  if (
    !attempt ||
    (attempt.boot !== input.boot &&
      (!publishing || !canTakeOver(db, input, target, attempt.proposal)))
  )
    return conflict("lease-lost");
  // A successor holds publication authority only. It cannot run the worker,
  // even after it takes over the lease for a new reservation.
  if (!publishing && attempt.offer_boot !== input.boot)
    return conflict("effect-forbidden");
  if (
    attempt.boot === input.boot
      ? attempt.grant_rev !== BigInt(input.grantRevision)
      : !grantContinues(db, input, attempt.grant_rev)
  )
    return grantStale;
  const ownership = checkEffectDuty(
    db,
    input,
    target,
    readOwnerDuty(attempt.duty),
  );
  if (!ownership.ok) return ownership;
  const { workId, attempt: number, expectedEvidenceRevision, nowMs } = input;
  /** An edit of the issue after the agent finished leaves its result standing,
   * a withdrawn start does not. */
  const resultEvidence = (found: ReturnType<typeof currentAttemptEvidence>) => {
    if (found === "unread") return found;
    if (startWithdrawn(db, workId, number)) return "stale";
    if (found === "current") return found;
    return editedIssueAdmits(
      db,
      workId,
      number,
      expectedEvidenceRevision,
      nowMs,
      pickupLabels,
    )
      ? "current"
      : "stale";
  };
  const strict = currentAttemptEvidence(
    db,
    workId,
    number,
    expectedEvidenceRevision,
    nowMs,
  );
  const finished = publishesChange(target) && attempt.proposal !== null;
  const evidence = finished ? resultEvidence(strict) : strict;
  if (evidence !== "current")
    return conflict(
      evidence === "unread" ? "evidence-unread" : "stale-evidence",
    );
  return {
    ok: true,
    attempt,
    ownerExpiresAtMs: ownership.expiresAtMs,
  } as const;
}

/** The one push of a change, and the draft that shows it. */
const publishesChange = (target: EffectTarget) =>
  opensPullRequest(target) || isGitPushTarget(target);

/** What publishes a recorded result: the one push and the draft of an issue, or
 * the push, the answers to the review and the tracker writes of a pull request.
 * The tracker writes of an issue belong to its claim instead. */
const publishes = (workId: string, target: EffectTarget) =>
  publishesChange(target) ||
  (workId.startsWith("pull:") &&
    (!!threadWrite(target) || isTrackerWrite(target)));

/** Keep the admitting incarnation on each unresolved effect until it
 * settles. A successor can take the lease only to publish the recorded result:
 * for a push while the attempt has made none, for the draft of that push, and
 * for what a pull request's result writes besides. */
function canTakeOver(
  db: Queries,
  { workId, attempt }: EffectAttempt,
  target: EffectTarget,
  proposal: string | null,
) {
  return (
    keepsResult(workId) &&
    proposal !== null &&
    (!opensPullRequest(target) ||
      pushedHead(db, workId, target, attempt) !== undefined) &&
    (!isGitPushTarget(target) || !hasPushed(db, workId, attempt)) &&
    !first(
      db,
      sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND status IN ('possibly-started','running','possibly-sent','escalated') LIMIT 1`,
    )
  );
}

const hasPushed = (db: Queries, workId: string, attempt: number) =>
  !!first(
    db,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND effect_kind='git.push' AND ${madeEffect} LIMIT 1`,
  );

export function bindPublisherLease(
  tx: Queries,
  { workId, attempt, boot, grantRevision }: EffectAttempt,
  priorBoot: string,
) {
  if (priorBoot === boot) return;
  tx.run(sql`UPDATE attempt SET boot=${boot}
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
  tx.run(sql`UPDATE attempt_recovery SET grant_rev=${grantRevision}
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`);
}

export const opensPullRequest = (
  target: EffectTarget,
): target is Extract<EffectTarget, { action: "pr-open" }> =>
  "action" in target && target.action === "pr-open";

/** The commit that this work last pushed to a branch, as far as it is proved. */
export function pushedHead(
  tx: Queries,
  workId: string,
  { repo, headBranch }: { readonly repo: string; readonly headBranch: string },
  attempt: number,
): string | undefined {
  return first<{ head: string }>(
    tx,
    sql`SELECT json_extract(target_body,'$.expectedNewHeadSha') AS head FROM effect
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND effect_kind='git.push' AND ${madeEffect}
      AND json_extract(target_body,'$.repo')=${repo} AND json_extract(target_body,'$.branch')=${headBranch}
      ORDER BY consumed_ms DESC LIMIT 1`,
  )?.head;
}

export const threadWrite = (target: EffectTarget) =>
  "action" in target &&
  (target.action === "reply-thread" || target.action === "resolve-thread")
    ? target
    : undefined;
