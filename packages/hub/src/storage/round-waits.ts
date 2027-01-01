// Scope: deadlines for a managed pull's waits on forge evidence, checks, and
// review. The readiness read keeps the start so the deadline survives restart.
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import {
  awaitsChecks,
  headChecks,
  type PullReadinessFacts,
} from "../core/pull-readiness.ts";
import {
  awaitsReviewWitness,
  conflictBase,
  outstandingRoundWork,
  type RepairReadWait,
  reviewEvidenceAt,
  type RoundDecision,
  type RoundWait,
  REPAIR_READ_BOUND_MS,
  roundReadiness,
} from "../drives/round.ts";
import { first, type Queries } from "./connection.ts";
import { answeredPoints } from "./publication.ts";
import type { ChecksRead } from "./pull-waits.ts";
import {
  failedReadinessSince,
  openPullsWithLatest,
  readinessDeadlinesAfter,
  unreadSince,
} from "./readiness-attempt.ts";
import { canonicalJson, jsonOrNone, offerPayloadOf } from "./records.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { SourceItemRef, TrustedRead } from "./source-model.ts";
import { RELEASED_BEFORE_START } from "./unstarted.ts";
import { workIdOf } from "./work-id.ts";

type Pull = Extract<TrustedRead, { kind: "forge" }>["observation"];
const WAIT_MS = REPAIR_READ_BOUND_MS;
export const REPAIR_PLACE_WAIT = "repair-place-wait";
export const PULL_READINESS = "pull-readiness";

interface Wait {
  readonly reason: RepairReadWait;
  readonly since: number;
  readonly evidence: string;
  /** Set while the newest read could not confirm a wait for checks or a
   * reviewer: `since` without the time that nobody read the pull. A later read
   * that finds the wait unchanged counts from `since` again. */
  readonly countedFrom?: number;
  /** Set once the wait rests on a conflict with an older base commit. That is
   * none where a host looks first: a wait there began at this later read, or
   * not at all. */
  readonly withLook?: number | null;
}

const startOf = ({ since, countedFrom }: Wait) => countedFrom ?? since;

const waitMergeable = ({ mergeable, earlierComparison }: PullReadinessFacts) =>
  mergeable === "UNKNOWN"
    ? (earlierComparison?.mergeable ?? "UNKNOWN")
    : mergeable;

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
    waitMergeable(facts),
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
    ...(facts.reviewFindings === undefined ? [] : [facts.reviewFindings]),
  ]);
  return createHash("sha256").update(evidence).digest("hex");
}

/** Whether a host looked before a launch and found the conflict gone that the
 * forge reports between this head and this base commit. */
export function clearedConflict(
  db: Queries,
  workId: string,
  headSha: string | null,
  compared: string | undefined,
): boolean {
  if (!compared) return false;
  const round = (field: string) =>
    sql`json_extract(${offerPayloadOf(workId)},${sql.raw(`'$.round.${field}'`)})`;
  return !!first(
    db,
    sql`SELECT 1 FROM attempt_recovery AS r
      JOIN attempt AS a ON a.p=r.p AND a.work_id=r.work_id AND a.attempt_no=r.attempt_no
      JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId}
        AND json_extract(a.proposal,'$.roundConflictGone') IS 1 AND ${RELEASED_BEFORE_START}
        AND ${round("headSha")}=${headSha}
        AND coalesce(${round("comparedBaseSha")},${round("baseSha")})=${compared} LIMIT 1`,
  );
}

/** What a read waits for. A conflict with an older base commit is named by
 * itself: it is a wait only while no host looks first whether it is real. */
function reasonOfRead(
  db: Queries,
  ref: SourceItemRef,
  readiness: PullReadinessFacts | undefined,
  pull: Pull,
): RepairReadWait | "older-conflict" | undefined {
  const isDraft = pull.isDraft === true;
  const workId = workIdOf(ref) ?? "";
  const compared = conflictBase(readiness, pull.baseSha ?? "");
  const cleared = clearedConflict(db, workId, pull.headSha, compared);
  const read = roundReadiness(readiness, isDraft, cleared);
  if (read.kind === "wait") return read.reason;
  if (read.kind === "conflict")
    return read.comparedBaseSha ? "older-conflict" : undefined;
  if (!workId || !awaitsReviewWitness(readiness, isDraft)) return undefined;
  const { points, failed } = outstandingRoundWork(
    read,
    answeredPoints(db, workId),
  );
  return points.length + failed.length ? undefined : "reviewer";
}

/** The known wait after a read that cannot prove it ended. */
function keptWait(known: KnownWait, readAtMs: number, isOlder: boolean): Wait {
  const start = startWhileRead(known, readAtMs);
  const wait =
    known.wait.reason === "evidence"
      ? { ...known.wait, since: start }
      : { ...known.wait, countedFrom: start };
  if (isOlder) return { ...wait, withLook: null };
  return wait.withLook === null ? { ...wait, withLook: readAtMs } : wait;
}

export function roundWaitOfRead(
  db: Queries,
  ref: SourceItemRef,
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
): { readonly wait?: Wait; readonly checks: ChecksRead } {
  const none = { checks: { awaited: false, isUnchanged: false } };
  if (pull.state === undefined)
    return { checks: { awaited: undefined, isUnchanged: false } };
  if (pull.state !== "open" || !pull.headSha) return none;
  const found = reasonOfRead(
    db,
    ref,
    complete ? reviewEvidenceAt(facts, pull.observedAtMs) : undefined,
    pull,
  );
  if (!found) return none;
  const isOlder = found === "older-conflict";
  const reason = isOlder ? "evidence" : found;
  const prior = latestEvent(db, ref.partition, PULL_READINESS, ref.item);
  const known = waitOn(db, ref, prior, pull.headSha);
  // An incomplete page of checks or comments cannot prove the known wait
  // ended. Keep it until a sufficient read shows a change.
  const unknown = { checks: { awaited: undefined, isUnchanged: false } };
  if (reason === "evidence" && known)
    return { wait: keptWait(known, pull.observedAtMs, isOlder), ...unknown };
  const evidence = evidenceOf(pull, facts, complete);
  const continues =
    known?.wait.reason === reason && known.wait.evidence === evidence;
  const wait = {
    reason,
    evidence,
    since: continues ? confirmedStart(known) : pull.observedAtMs,
    ...(isOlder ? { withLook: null } : {}),
  };
  if (reason === "evidence") return { wait, ...unknown };
  // A reviewer hides a check that still runs beside it.
  return {
    wait,
    checks: { awaited: awaitsChecks(facts), isUnchanged: !!continues },
  };
}

/** The start of a wait that a read found unchanged. One that already reached a
 * person keeps the start its notice names. */
const confirmedStart = (known: KnownWait) =>
  lastedWhileRead(known) ? startOf(known.wait) : known.wait.since;

interface KnownWait {
  readonly wait: Wait;
  /** Until when the read that showed the wait speaks for the pull. */
  readonly freshUntilMs: number;
}

/** The wait that the last stored read of this head shows. A read that failed
 * since then ends what that one says. */
function waitOn(
  db: Queries,
  ref: SourceItemRef,
  event: ReturnType<typeof latestEvent>,
  headSha: string,
): KnownWait | undefined {
  const wait = event?.body.roundWait as Wait | undefined;
  const freshUntilMs = speaksUntil(db, ref, event, headSha);
  return wait && freshUntilMs !== undefined
    ? { wait, freshUntilMs }
    : undefined;
}

/** Until when this read speaks for the pull, if it read this head. */
const speaksUntil = (
  db: Queries,
  ref: SourceItemRef,
  event: ReturnType<typeof latestEvent>,
  headSha: string,
): number | undefined =>
  event?.body.headSha === headSha
    ? Math.min(
        Number(event.body.expiresAtMs),
        unreadSince(db, ref, event.occurredAtMs) ?? Infinity,
      )
    : undefined;

export const readSpeaksUntil = (
  db: Queries,
  ref: SourceItemRef,
  headSha: string,
) =>
  speaksUntil(
    db,
    ref,
    latestEvent(db, ref.partition, PULL_READINESS, ref.item),
    headSha,
  );

/** Whether the wait lasted its hour while the Hub still read the pull. Time
 * after the last read went stale says nothing about the pull. */
const lastedWhileRead = ({ wait, freshUntilMs }: KnownWait) =>
  startOf(wait) + WAIT_MS <= freshUntilMs;

/** Move the start of a wait past the time without a fresh read. The forge
 * works some answers out only when asked, so such a wait did not go on then.
 * One that already reached a person keeps its start, and so its notice. */
const startWhileRead = (known: KnownWait, readAtMs: number) =>
  lastedWhileRead(known)
    ? startOf(known.wait)
    : startOf(known.wait) + Math.max(0, readAtMs - known.freshUntilMs);

/** The known wait as it stands where a host looks first, or where none does. */
function knownWith(
  looks: () => boolean,
  known: KnownWait | undefined,
): KnownWait | undefined {
  if (known?.wait.withLook === undefined || !looks()) return known;
  const { evidence, withLook } = known.wait;
  return withLook === null
    ? undefined
    : { ...known, wait: { reason: "evidence", evidence, since: withLook } };
}

/** Use the latest read of this head. A brief gap between reads keeps a known
 * wait in view. A wait that no read confirmed for its hour stays with the Hub:
 * a person cannot make up for a read the Hub itself owes. */
export function roundWaitHandoff(
  db: Queries,
  ref: SourceItemRef,
  headSha: string,
  decision: RoundDecision,
  nowMs: number,
  looks: () => boolean,
): { decision: RoundDecision; since?: number } {
  if (decision.kind !== "wait") return { decision };
  const { reason } = decision;
  if (reason !== "checks" && reason !== "reviewer" && reason !== "evidence")
    return { decision };
  const read = latestEvent(db, ref.partition, PULL_READINESS, ref.item);
  const known = knownWith(looks, waitOn(db, ref, read, headSha));
  if (known && (reason === "evidence" || known.wait.reason === reason))
    return {
      decision: handoff(decision, known, nowMs),
      since: startOf(known.wait),
    };
  const since =
    reason === "evidence" ? failedReadinessSince(db, ref, headSha) : undefined;
  return since === undefined ? { decision } : { decision, since };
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
  known: KnownWait,
  nowMs: number,
): RoundDecision {
  const waitingFor = known.wait.reason;
  const deadlineAtMs = startOf(known.wait) + WAIT_MS;
  return nowMs >= deadlineAtMs && lastedWhileRead(known)
    ? { kind: "person", reason: "wait-expired", waitingFor, deadlineAtMs }
    : decision;
}

/** Read the deadlines for Work and Inbox to wake without another forge read. */
export function repairWaitDeadlinesAfter(fromMs: number) {
  const body = jsonOrNone(sql`e.body`);
  const since = sql`COALESCE(json_extract(${body},'$.roundWait.countedFrom'),json_extract(${body},'$.roundWait.since'))`;
  return sql`
    SELECT i.p AS partition,i.item,${since}+${WAIT_MS} AS at
    FROM ${openPullsWithLatest(PULL_READINESS)}
    WHERE h.p>='repo:' AND h.p<'repo;' AND i.source_state='open'
      AND ${since}>${fromMs - WAIT_MS}
      AND i.head_sha=json_extract(${body},'$.headSha')
    UNION ALL ${readinessDeadlinesAfter(fromMs, WAIT_MS)}
  `;
}
