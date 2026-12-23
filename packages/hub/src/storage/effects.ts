import { approvedPublication } from "./publication-record.ts";
import { currentRoundComparison } from "./publication-round.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  type EffectAdmittedReply,
  type EffectTarget,
  type EffectKind,
  type JournalChainEntry,
  isForgeWriteTarget,
  isGitPushTarget,
  isLaunchTarget,
  isPrMergeTarget,
  isTrackerWriteTarget,
} from "@jig/protocol/contract";
import {
  effectDigest as digestOf,
  type JournalIdentity,
} from "@jig/protocol/effect-journal";
import { sql } from "drizzle-orm/sql";
import {
  failure,
  synchronousValue,
  validDigest,
} from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { advanceBurnTip, verifyJournalExtension } from "./burn.ts";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  refuse,
  readQuery,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { assigned, roundOfAttempt } from "./drive-rounds.ts";
import {
  appliedFollowupWrite,
  isTrackerWrite,
  sameTrackerWrite,
  withinFollowup,
} from "./followup.ts";
import { grantContinues } from "./enrollment-records.ts";
import { editedIssueAdmits, startWithdrawn } from "./edited-issue.ts";
import { madeEffect } from "./publication.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  canonicalJson,
  type CheckedHost,
  decidedNow,
  parseStoredJson,
} from "./records.ts";
import {
  checkWorkReplay,
  conflict,
  grantStale,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
  workAdmissionRefusal,
} from "./replay.ts";
import {
  currentAttemptEvidence,
  type ExclusiveTarget,
  targetKey,
} from "./work.ts";
import { keepsResult } from "./work-id.ts";

export interface EffectAttempt extends CheckedHost {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly authorityGeneration: number;
  readonly expectedEvidenceRevision: number;
}

export interface EffectReservation extends EffectAttempt, KeyedRequest {
  /** Identifiers and deadlines resolved by the authenticated caller. */
  readonly reservationId: string;
  readonly evidenceDeadlineAtMs: number;
  readonly effectKind: EffectKind;
  readonly effectDigest: string;
  readonly target: EffectTarget;
  /** What the effect holds. Without it, everything its attempt claimed. */
  readonly exclusiveTargets?: readonly ExclusiveTarget[];
}

export interface ConsumeEffect extends EffectAttempt {
  readonly id: string;
  readonly reservationId: string;
  readonly invocationId: string;
  readonly journalTipSeq: number;
  readonly journalTipDigest: string;
  readonly anchorExtension?: readonly JournalChainEntry[];
  readonly patchDigest?: string;
}

export type AdmissionReceipt = Readonly<EffectAdmittedReply["payload"]>;

interface ReservationReceipt {
  readonly reservationId: string;
  readonly expiresAtMs: number;
  readonly effectDigest: string;
}

interface StoredEffect {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly status: string;
  readonly invocation: string | null;
  readonly effect_kind: EffectKind;
  readonly digest: string;
  readonly target_body: string;
  readonly expires_ms: bigint;
  readonly host_id: string;
  readonly boot: string;
  readonly evidence_rev: bigint;
  readonly evidence_deadline_ms: bigint;
  readonly evidence: string;
  readonly consumed_ms: bigint | null;
  readonly consume_anchor_seq: bigint | null;
  readonly burn_retry_seq: bigint | null;
  readonly burn_retry_digest: string | null;
}

export function storedEffect(db: Queries, reservation: string) {
  return first<StoredEffect>(
    db,
    sql`
    SELECT e.work_id,e.attempt_no,e.status,e.invocation,e.effect_kind,e.digest,e.target_body,e.expires_ms,e.evidence,e.consumed_ms,a.host_id,a.boot,
      r.evidence_rev,r.evidence_deadline_ms,r.consume_anchor_seq,r.burn_retry_seq,r.burn_retry_digest
    FROM effect AS e JOIN attempt AS a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
    JOIN effect_recovery AS r ON r.p=e.p AND r.reservation=e.reservation
    WHERE e.p='work' AND e.reservation=${reservation}`,
  );
}

/** Whether the enrollment that made this effect has ended, by a revocation or
 * because the host left. The same host may be enrolled again since, under a
 * later revision of its grant. */
export function enrollmentEnded(
  db: Queries,
  { host_id, work_id, attempt_no }: StoredEffect,
): boolean {
  return !!first(
    db,
    sql`SELECT 1 FROM attempt_recovery AS r JOIN event_record AS ended
      ON ended.p='directory' AND ended.family='revocation' AND ended.entity=${host_id}
        AND ended.revision>r.grant_rev
      WHERE r.p='work' AND r.work_id=${work_id} AND r.attempt_no=${attempt_no} LIMIT 1`,
  );
}

function readyAttempt(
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
  }>(
    db,
    sql`
    SELECT a.expires_ms,a.patch_digest,a.proposal,r.grant_rev,a.boot,o.boot AS offer_boot FROM attempt AS a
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
  return { ok: true, attempt } as const;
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

function bindPublisherLease(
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

function validateAttempt(input: EffectAttempt) {
  [input.hostId, input.boot, input.workId, input.leaseId].forEach(identifier);
  safeInteger(input.attempt, "attempt", 1);
  safeInteger(input.authorityGeneration, "authority generation", 1);
  safeInteger(input.expectedEvidenceRevision, "expected evidence revision", 1);
  safeInteger(input.grantRevision, "grant revision", 1);
  safeInteger(input.nowMs, "effect time");
}

function hexIdentity(value: string) {
  if (!/^[a-f0-9]{32}$/.test(value))
    throw new HubStorageError("invalid-input", "invalid effect identity");
  return value;
}

function targetMatchesKind(kind: EffectKind, target: EffectTarget): boolean {
  switch (kind) {
    case "launch":
      return isLaunchTarget(target) && target.workflow !== "owner.duty";
    case "git.push":
      return isGitPushTarget(target);
    case "forge.write":
      return isForgeWriteTarget(target) && target.action !== "rerun-checks";
    case "tracker.write":
      return isTrackerWriteTarget(target);
    case "pr.merge":
      return isPrMergeTarget(target);
  }
}

function replayReservation(outcome: unknown) {
  if (
    typeof outcome !== "object" ||
    outcome === null ||
    !("reservationId" in outcome) ||
    typeof outcome.reservationId !== "string" ||
    !("expiresAtMs" in outcome) ||
    !("effectDigest" in outcome) ||
    typeof outcome.effectDigest !== "string" ||
    !validDigest(outcome.effectDigest)
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid reservation replay receipt",
    );
  const value: ReservationReceipt = {
    reservationId: hexIdentity(outcome.reservationId),
    expiresAtMs: storedInteger(
      outcome.expiresAtMs,
      "replayed reservation expiry",
    ),
    effectDigest: outcome.effectDigest,
  };
  return { ...unchanged, value };
}

function unspentReservation(db: Queries, input: ConsumeEffect) {
  const {
    id,
    reservationId,
    invocationId,
    workId,
    attempt,
    hostId,
    boot,
    nowMs,
    expectedEvidenceRevision,
  } = input;
  const spent = first<{ caller: string }>(
    db,
    sql`SELECT caller FROM (
      SELECT caller FROM spent_admission WHERE operation='OP-EFF-02' AND identity=${reservationId}
      UNION ALL
      SELECT caller FROM spent_admission WHERE operation='OP-EFF-02' AND invocation=${invocationId}
      UNION ALL
      SELECT caller FROM spent_admission WHERE operation='OP-EFF-02' AND caller=${hostId} AND request_id=${id}
    ) ORDER BY (caller=${hostId}) DESC LIMIT 1`,
  );
  if (spent)
    return spent.caller === hostId
      ? conflict("already-consumed")
      : refuse("work-unavailable");
  const effect = storedEffect(db, reservationId);
  if (
    !effect ||
    effect.host_id !== hostId ||
    effect.boot !== boot ||
    effect.work_id !== workId ||
    Number(effect.attempt_no) !== attempt
  )
    return conflict("lease-lost");
  if (effect.invocation !== null) return conflict("already-consumed");
  if (effect.status !== "reserved") return conflict("lease-lost");
  if (Number(effect.expires_ms) <= nowMs)
    return conflict("reservation-expired");
  if (Number(effect.evidence_rev) !== expectedEvidenceRevision)
    return conflict("stale-evidence");
  return { ok: true, effect } as const;
}

function checkAdmissionTarget(
  tx: Queries,
  input: ConsumeEffect,
  effect: StoredEffect,
  current: Extract<ReturnType<typeof readyAttempt>, { ok: true }>["attempt"],
  verifiedHosts: readonly string[],
) {
  const { reservationId, workId, attempt, authorityGeneration } = input;
  if (
    !first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND reservation=${reservationId}
          AND work_id=${workId} AND attempt_no=${attempt}`,
    )
  )
    return conflict("exclusive-target-conflict");
  const target = parseStoredJson(effect.target_body);
  if (
    !effectTargetIsValid(
      effect.effect_kind,
      target,
      effect.digest,
      workId,
      attempt,
      authorityGeneration,
    )
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored reservation target",
    );
  if (
    effect.effect_kind === "git.push" &&
    (!isGitPushTarget(target) ||
      !input.patchDigest ||
      input.patchDigest !== target.patchDigest ||
      input.patchDigest !== current.patch_digest ||
      current.proposal === null)
  )
    return conflict("proposal-mismatch");
  // What is said about a change rests on the proposal the Hub has recorded.
  // A pickup attempt's pre-launch tracker claim (state move / assign) runs
  // before the proposal exists.
  if (
    (threadWrite(target) ||
      (effect.effect_kind === "tracker.write" &&
        !workId.startsWith("issue:"))) &&
    current.proposal === null
  )
    return conflict("proposal-mismatch");
  if (!publicationMatches(tx, current.proposal, target, input, verifiedHosts))
    return conflict("proposal-mismatch");
  return undefined;
}

function consumeJournal(
  tx: Queries,
  journal: JournalIdentity,
  input: ConsumeEffect,
) {
  const { hostId, boot, invocationId, reservationId } = input;
  const proof = verifyJournalExtension(
    tx,
    journal,
    { seq: input.journalTipSeq, digest: input.journalTipDigest },
    input.anchorExtension ?? [],
  );
  if (proof.kind === "overflow") return conflict("escalation-required");
  if (proof.kind === "invalid") return conflict("reconciliation-proof-invalid");
  const newest = proof.links.findLast(
    (link) => link.invocationId === invocationId,
  );
  const prior = first<{ entry_kind: string; reservation: string }>(
    tx,
    sql`
          SELECT entry_kind,reservation FROM journal_invocation WHERE p='work' AND host_id=${hostId} AND boot=${boot} AND invocation=${invocationId}`,
  );
  if (
    (newest?.entryKind ?? prior?.entry_kind) !== "consume-pending" ||
    (newest?.reservationId ?? prior?.reservation) !== reservationId
  )
    return conflict("reconciliation-proof-invalid");
  return { ok: true, tip: proof.tip, links: proof.links } as const;
}

interface ClaimedTarget {
  readonly kind: string;
  readonly id: string;
  readonly reservation: string | null;
}

/** What the attempt claimed, and which effect holds each part of it. A
 * reservation nobody consumed in time holds nothing, so it is closed here. */
function claimedTargets(
  tx: Queries,
  workId: string,
  attempt: number,
  nowMs: number,
): readonly ClaimedTarget[] {
  const expired = sql`SELECT reservation FROM effect WHERE p='work' AND work_id=${workId}
    AND attempt_no=${attempt} AND status='reserved' AND expires_ms<=${nowMs}`;
  tx.run(
    sql`UPDATE exclusive_target SET reservation=NULL WHERE p='work' AND reservation IN (${expired})`,
  );
  tx.run(
    sql`UPDATE effect SET status='abandoned' WHERE p='work' AND reservation IN (${expired})`,
  );
  return tx.all<ClaimedTarget>(
    sql`SELECT resource_kind AS kind,resource_id AS id,reservation FROM exclusive_target
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`,
  );
}

function withinClaim(
  claimed: readonly ClaimedTarget[],
  target: EffectTarget,
): boolean {
  const branch =
    "branch" in target
      ? target.branch
      : "headBranch" in target
        ? target.headBranch
        : undefined;
  const refs = claimed
    .filter(({ kind }) => kind === "branch")
    .map(({ id }) => (parseStoredJson(id) as readonly unknown[]).at(-1));
  return branch === undefined || refs.includes(`refs/heads/${branch}`);
}

/** An attempt writes only to the repository it was offered, whatever else its
 * host may reach. An offer that no feed announced names no repository. */
function withinOffer(
  tx: Queries,
  { workId, attempt, target }: EffectReservation,
): boolean {
  if (!("repo" in target)) return true;
  const offered = first<{ repo: string; base: string | null }>(
    tx,
    sql`SELECT json_extract(s.delta,'$.repo') AS repo,
      json_extract(s.delta,'$.target.baseBranch') AS base FROM attempt_recovery AS r
      JOIN stream_delta AS s ON s.p=r.p AND s.audience='dispatcher'
        AND json_extract(s.delta,'$.offerId')=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  if (!offered) return true;
  if (offered.repo !== target.repo.toLowerCase()) return false;
  const { base } = offered;
  if (base === null) return true;
  if (opensPullRequest(target))
    return target.baseBranch === base && target.headBranch !== base;
  return !("branch" in target) || target.branch !== base;
}

const threadWrite = (target: EffectTarget) =>
  "action" in target &&
  (target.action === "reply-thread" || target.action === "resolve-thread")
    ? target
    : undefined;

function publicationMatches(
  tx: Queries,
  proposal: string | null,
  target: EffectTarget,
  input: EffectAttempt,
  verifiedHosts: readonly string[],
): boolean {
  const decision =
    "publicationDecisionId" in target && target.publicationDecisionId;
  if (!decision) return true;
  const preview = approvedPublication(
    tx,
    proposal,
    decision,
    input,
    verifiedHosts,
  );
  if (!preview) return false;
  if (isGitPushTarget(target)) {
    const round = preview.round;
    return (
      target.expectedNewHeadSha === preview.commit &&
      (!round ||
        (target.expectedHeadSha === round.headSha &&
          target.patchDigest === round.patchDigest &&
          currentRoundComparison(tx, input.workId, round)))
    );
  }
  const thread = threadWrite(target);
  const round = preview.round;
  if (!thread || !round || thread.prNumber !== round.prNumber) return false;
  if (
    !currentRoundComparison(tx, input.workId, round) &&
    !currentRoundComparison(tx, input.workId, round, preview.commit)
  )
    return false;
  return round.replies.some(
    (reply) =>
      reply.threadId === thread.threadId &&
      reply.threadRevision === thread.threadRevision &&
      (thread.action === "reply-thread" || reply.resolve) &&
      digestBytes(new TextEncoder().encode(reply.body)) === thread.bodyDigest,
  );
}

/** A round moves its branch from the head it is bound to, and writes only to
 * the threads it was given. No other attempt writes to a thread or launches a
 * review: the round's own list is the complete one this Hub has read. */
function withinRound(
  tx: Queries,
  { workId, attempt, target, effectKind }: EffectReservation,
): boolean {
  const round = roundOfAttempt(tx, workId, attempt);
  if ("workflow" in target)
    return round
      ? target.workflow === round.task
      : target.workflow !== "review.respond";
  const thread = threadWrite(target);
  if (!round) return !thread;
  if (effectKind === "git.push" && "expectedHeadSha" in target)
    return target.expectedHeadSha === round.headSha;
  if (
    thread?.prNumber !== round.prNumber ||
    !assigned(round, thread.threadId, thread.threadRevision)
  )
    return false;
  return (
    thread.action === "reply-thread" ||
    !!first(
      tx,
      sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
        AND json_extract(target_body,'$.action')='reply-thread'
        AND json_extract(target_body,'$.threadId')=${thread.threadId} AND ${madeEffect}`,
    )
  );
}

export const opensPullRequest = (
  target: EffectTarget,
): target is Extract<EffectTarget, { action: "pr-open" }> =>
  "action" in target && target.action === "pr-open";

/** Matches the effects that count as this one, whatever their content. */
function sameEffect(
  effectKind: EffectReservation["effectKind"],
  target: EffectTarget,
) {
  if (effectKind === "launch") return sql`effect_kind='launch'`;
  if (opensPullRequest(target))
    return sql`json_extract(target_body,'$.action')='pr-open'`;
  const thread = threadWrite(target);
  if (thread)
    return sql`json_extract(target_body,'$.action')=${thread.action}
      AND json_extract(target_body,'$.threadId')=${thread.threadId}`;
  if ("expectedHeadSha" in target && target.expectedHeadSha)
    return sql`effect_kind='git.push'`;
  return isTrackerWrite(target)
    ? sql`(effect_kind='tracker.write' AND ${sameTrackerWrite(target)})`
    : sql`0`;
}

/** One attempt launches once, opens one pull request, moves an existing branch
 * once, replies once to a thread, and comments once on the issue of its merge
 * and closes it once, whatever their content, and never repeats the very effect
 * it already made. One still under way counts, whichever targets it holds. A
 * runtime fence proves the worker can no longer run, so a later launch needs a
 * new attempt. A write that the owner found was never made may be asked for
 * again. A successor pushes once, whatever the branch. */
function alreadyAsked(
  tx: Queries,
  request: EffectReservation,
  successor: boolean,
): boolean {
  const { workId, attempt, effectKind, effectDigest, target } = request;
  if (appliedFollowupWrite(tx, workId, attempt, target)) return true;
  const same =
    successor && isGitPushTarget(target)
      ? sql`effect_kind='git.push'`
      : sameEffect(effectKind, target);
  return !!first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND status NOT IN ('abandoned','definite-refusal')
      AND (status<>'confirmed-absent' OR json_extract(evidence,'$.absenceEvidence.kind')='runtime-fence')
      AND (status<>'operator-resolved' OR json_extract(evidence,'$.operatorDecision.decision')<>'absent')
      AND (digest=${effectDigest} OR ${same}) LIMIT 1`,
  );
}

/** What the owner found never made may be asked for again exactly as it was
 * approved. Until it is made, the attempt may ask for no other of its kind, so
 * a mistaken owner cannot let the host make something different. */
function replacesAnother(tx: Queries, request: EffectReservation): boolean {
  const { workId, attempt, effectKind, effectDigest, target } = request;
  const action = "action" in target ? target.action : null;
  const thread = threadWrite(target)?.threadId ?? null;
  return !!first(
    tx,
    sql`SELECT 1 FROM effect AS missing WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND effect_kind=${effectKind} AND json_extract(target_body,'$.action') IS ${action}
      AND json_extract(target_body,'$.threadId') IS ${thread}
      AND ${isTrackerWrite(target) ? sameTrackerWrite(target) : sql`1`}
      AND status='operator-resolved' AND json_extract(evidence,'$.operatorDecision.decision')='absent'
      AND digest<>${effectDigest} AND NOT EXISTS (
        SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
          AND digest=missing.digest AND ${madeEffect}) LIMIT 1`,
  );
}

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

function hasDraftPush(
  tx: Queries,
  { target, workId, attempt }: EffectReservation,
) {
  return !opensPullRequest(target) || !!pushedHead(tx, workId, target, attempt);
}

type SignUnderFence = <T>(
  emit: () => T,
  host?: Omit<CheckedHost, "nowMs">,
) => Promise<RecoveryResult<T> | typeof grantStale>;

export function effectOperations(
  mutate: RecoveryMutation,
  read: Queries,
  instanceId: string,
  sign: SignUnderFence,
  now: () => number,
  pickupLabels: readonly string[] = [],
) {
  const ready = (tx: Queries, input: EffectAttempt, target: EffectTarget) =>
    readyAttempt(tx, input, target, pickupLabels);
  const issuable = new WeakSet<AdmissionReceipt>();
  return {
    reserveEffect(
      request: EffectReservation,
      verifiedHosts: readonly string[] = [],
      authorizedPolicy?: Parameters<typeof withinFollowup>[4],
    ) {
      validateAttempt(request);
      const {
        workId,
        attempt,
        leaseId,
        reservationId,
        grantRevision,
        authorityGeneration,
        expectedEvidenceRevision,
        effectKind,
        effectDigest,
        target,
        evidenceDeadlineAtMs,
      } = request;
      hexIdentity(reservationId);
      safeInteger(evidenceDeadlineAtMs, "effect evidence deadline");
      if (
        !targetMatchesKind(effectKind, target) ||
        target.bindingAuthorityGeneration !== authorityGeneration ||
        effectDigest !== digestOf({ effectKind, workId, attempt, target })
      )
        throw new HubStorageError(
          "invalid-input",
          "invalid effect target or digest",
        );
      const asked = request.exclusiveTargets?.map(targetKey);
      if (
        asked &&
        (!asked.length ||
          new Set(asked.map(({ kind, id }) => canonicalJson([kind, id])))
            .size !== asked.length)
      )
        throw new HubStorageError(
          "invalid-input",
          "expected distinct authorized effect targets",
        );
      const identity = replayIdentity(
        request.hostId,
        "OP-EFF-01",
        request,
        {
          workId,
          attempt,
          leaseId,
          grantRevision,
          expectedEvidenceRevision,
          effectKind,
          effectDigest,
          target,
        },
        request.nowMs,
      );
      const body = canonicalJson(target);
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const input = decidedNow(request, now);
          const { nowMs } = input;
          const checked = checkWorkReplay(tx, input, identity, "continue");
          if (!checked.ok) return checked;
          if (checked.replay.kind === "prior")
            return replayReservation(checked.replay.outcome);
          const current = ready(tx, input, target);
          if (!current.ok) return current;
          if (
            !publicationMatches(
              tx,
              current.attempt.proposal,
              target,
              input,
              verifiedHosts,
            )
          )
            return conflict("proposal-mismatch");
          const expiresAtMs = Math.min(
            nowMs + 60_000,
            storedInteger(current.attempt.expires_ms, "lease expiry"),
            evidenceDeadlineAtMs,
          );
          if (expiresAtMs <= nowMs) return conflict("lease-lost");
          const claimed = claimedTargets(tx, workId, attempt, nowMs);
          if (
            !withinClaim(claimed, target) ||
            !withinOffer(tx, request) ||
            !withinRound(tx, request) ||
            !withinFollowup(tx, workId, attempt, target, authorizedPolicy)
          )
            return conflict("effect-forbidden");
          const targets = asked ?? claimed;
          if (
            !targets.length ||
            first(
              tx,
              sql`SELECT 1 FROM effect WHERE p='work' AND reservation=${reservationId}`,
            ) ||
            targets.some(
              ({ kind, id }) =>
                !claimed.some(
                  (held) =>
                    held.kind === kind &&
                    held.id === id &&
                    held.reservation === null,
                ),
            )
          )
            return conflict("exclusive-target-conflict");
          if (
            alreadyAsked(
              tx,
              request,
              current.attempt.offer_boot !== input.boot,
            ) ||
            replacesAnother(tx, request) ||
            // Its proof names the pushed commit, so without one it never settles.
            !hasDraftPush(tx, request)
          )
            return conflict("effect-forbidden");
          bindPublisherLease(tx, input, current.attempt.boot);
          tx.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,status,evidence)
          VALUES ('work',${reservationId},${workId},${attempt},${effectKind},${body},${effectDigest},${expiresAtMs},'reserved','{}')`);
          tx.run(sql`INSERT INTO effect_recovery (p,reservation,evidence_rev,evidence_deadline_ms)
          VALUES ('work',${reservationId},${expectedEvidenceRevision},${evidenceDeadlineAtMs})`);
          for (const { kind, id } of targets)
            tx.run(sql`UPDATE exclusive_target SET reservation=${reservationId}
            WHERE p='work' AND resource_kind=${kind} AND resource_id=${id}`);
          const value: ReservationReceipt = {
            reservationId,
            expiresAtMs,
            effectDigest,
          };
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, value };
        },
        { retryKey: identity.key },
      );
    },
    async consumeEffect(
      request: ConsumeEffect,
      verifiedHosts: readonly string[] = [],
    ) {
      validateAttempt(request);
      const {
        id,
        reservationId,
        invocationId,
        authorityGeneration,
        grantRevision,
        hostId,
        boot,
      } = request;
      identifier(id);
      hexIdentity(reservationId);
      hexIdentity(invocationId);
      const journal: JournalIdentity = {
        instanceId,
        hostId,
        incarnation: boot,
      };
      const result = await mutate("work", ["directory"], (tx, opId) => {
        const input = decidedNow(request, now);
        const { nowMs } = input;
        const refusal = workAdmissionRefusal(tx, input, "continue");
        if (refusal) return refusal;
        const checked = unspentReservation(tx, input);
        if (!checked.ok) return checked;
        const { effect } = checked;
        const target = parseStoredJson(effect.target_body) as EffectTarget;
        const current = ready(tx, input, target);
        if (!current.ok) return current;
        const targetRefusal = checkAdmissionTarget(
          tx,
          input,
          effect,
          current.attempt,
          verifiedHosts,
        );
        if (targetRefusal) return targetRefusal;
        const proof = consumeJournal(tx, journal, input);
        if (!proof.ok) return proof;
        const evidenceDeadlineAtMs = storedInteger(
          effect.evidence_deadline_ms,
          "effect evidence deadline",
        );
        const receiptExpiresAtMs = Math.min(
          storedInteger(current.attempt.expires_ms, "lease expiry"),
          evidenceDeadlineAtMs,
        );
        if (receiptExpiresAtMs <= nowMs) return conflict("lease-lost");
        advanceBurnTip(tx, journal, proof.links);
        const status =
          effect.effect_kind === "launch"
            ? "possibly-started"
            : "possibly-sent";
        tx.run(sql`UPDATE effect SET status=${status}, invocation=${invocationId}, consumed_ms=${nowMs}
          WHERE p='work' AND reservation=${reservationId}`);
        tx.run(
          sql`UPDATE effect_recovery SET consume_anchor_seq=${proof.tip.seq} WHERE p='work' AND reservation=${reservationId}`,
        );
        tx.run(
          sql`INSERT INTO spent_admission VALUES ('OP-EFF-02',${reservationId},${hostId},${id},${invocationId},${opId})`,
        );
        const value: AdmissionReceipt = Object.freeze({
          instanceId,
          reservationId,
          invocationId,
          effectKind: effect.effect_kind,
          effectDigest: effect.digest,
          hostId,
          incarnation: boot,
          authorityGeneration,
          grantRevision,
          admittedAtMs: nowMs,
          receiptExpiresAtMs,
          evidenceDeadlineAtMs,
        });
        return { ...changed, value };
      });
      if (result.ok) issuable.add(result.value);
      return result;
    },
    /** Sign a reservation receipt while the grant that reserved it is current. */
    async signReservation<T>(reservationId: string, emit: () => T) {
      const holder = readQuery(() =>
        first<{
          host_id: string;
          boot: string;
          grant_rev: bigint;
        }>(
          read,
          sql`SELECT a.host_id,a.boot,r.grant_rev FROM effect AS e
          JOIN attempt AS a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
          JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
          WHERE e.p='work' AND e.reservation=${reservationId}`,
        ),
      );
      if (!holder) return failure("invalid-input");
      return sign(emit, {
        hostId: holder.host_id,
        boot: holder.boot,
        grantRevision: storedInteger(holder.grant_rev, "attempt grant", 1),
      });
    },
    async signAdmission<T>(
      receipt: AdmissionReceipt,
      emit: (receipt: AdmissionReceipt) => T,
    ) {
      if (!issuable.delete(receipt)) return failure("duplicate-operation");
      const signed = await sign(
        () => {
          const effect = storedEffect(read, receipt.reservationId);
          if (
            now() >= receipt.receiptExpiresAtMs ||
            effect?.invocation !== receipt.invocationId ||
            (effect.status !== "possibly-started" &&
              effect.status !== "possibly-sent")
          )
            return failure("invalid-input");
          return synchronousValue(emit.bind(undefined, receipt));
        },
        {
          hostId: receipt.hostId,
          boot: receipt.incarnation,
          grantRevision: receipt.grantRevision,
        },
      );
      return signed.ok ? signed.value : signed;
    },
  };
}

function effectTargetIsValid(
  kind: EffectKind,
  target: unknown,
  digest: string,
  workId: string,
  attempt: number,
  generation: number,
): target is EffectTarget {
  if (
    typeof target !== "object" ||
    target === null ||
    !("bindingAuthorityGeneration" in target) ||
    target.bindingAuthorityGeneration !== generation
  )
    return false;
  const known = target as EffectTarget;
  return (
    targetMatchesKind(kind, known) &&
    digest === digestOf({ effectKind: kind, workId, attempt, target: known })
  );
}
