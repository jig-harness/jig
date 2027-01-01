import { checkNote } from "@jig/protocol/ready-check-note";
import { once } from "./item-facts.ts";
import { publisherBasePending } from "./base-mergeability.ts";
// The evidence and verdict of a governed read belong to the same decision as
// the pull projection. Both replay through the existing durable tables.
import { type SQL, sql } from "drizzle-orm/sql";
import {
  FAILED_CHECK_NAMES,
  headChecks,
  judgePull,
  OPEN_FINDING_LENGTH,
  OPEN_FINDING_NAMES,
  MERGE_REASONS,
  type MergeReason,
  type PullJudgment,
  type PullReadinessFacts,
  UNREAD_FACTS,
} from "../core/pull-readiness.ts";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { decidedNow, jsonOrNone } from "./records.ts";
import { recordReviewerHealth, reviewerReadFields } from "./reviewer-health.ts";
import { APPROVAL_FAMILY } from "./source-facts.ts";
import { readRow } from "./source-row.ts";
import { type WorkRepository, within } from "./work-repositories.ts";
import {
  matchesOpeningBase,
  openedPullEffect,
  openedPullNumber,
} from "./publication.ts";
import {
  SETTLEMENT_FAMILY,
  settlePull,
  unsettledMerge,
} from "./pull-settlement.ts";
import {
  authoredNumbers,
  TAKEOVER_FAMILY,
  takenNumbers,
  takeoverOfWork,
} from "./pull-takeover.ts";
import { carriedWaits, type WaitsBefore, waitsBefore } from "./pull-waits.ts";
import { appendEvent, decidingRevision, latestEvent } from "./source-events.ts";
import { unconfirmedDeliveries } from "./source-fence.ts";
import { pullItem } from "./source-facts.ts";
import {
  noteReadinessAttempt,
  READINESS_ATTEMPT,
  unansweredReadiness,
  unreadSince,
} from "./readiness-attempt.ts";
import type {
  CapturedTarget,
  SourceItemRef,
  SourceItemView,
  SourceTarget,
  TrustedReadCommit,
} from "./source-model.ts";

import { readySince, waitFacts, waitOnBase } from "./ready-since.ts";
import { standingObservation } from "./standing-merge.ts";
import { PULL_READINESS as FAMILY, roundWaitOfRead } from "./round-waits.ts";

const FRESH_MS = 120_000;
const QUIET_POLL_MS = 300_000;
export const PULL_POLL_LIMIT = 100;
const ACTIVE: readonly MergeReason[] = [
  "checks",
  "check-failed",
  "conflict",
  "behind-base",
  "threads",
  "findings",
  "changes-requested",
];
const FOR_A_PERSON: readonly MergeReason[] = ["review", "approval", "hold"];

/** Whether a pull only waits for a person or a reviewer. Such a verdict always
 * names a reason, so it allows no merge however long it stands. */
const isQuiet = ({ reasons, checks }: PullJudgment) =>
  !reasons.some((reason) => ACTIVE.includes(reason)) &&
  (reasons.includes("draft") ||
    (checks === "passed" &&
      reasons.some((reason) => FOR_A_PERSON.includes(reason))));

/** A quiet verdict lasts until its slower poll has had time to replace it.
 * Otherwise what the pull waits for would vanish between two polls. */
const lifetimeMs = (quiet: boolean) => FRESH_MS + (quiet ? QUIET_POLL_MS : 0);

const generationOf = (db: Queries) =>
  once(db, ["authority-generation"], () =>
    Number(
      first<{ generation: bigint }>(
        db,
        sql`SELECT generation FROM instance_root WHERE singleton=1`,
      )?.generation ?? 0,
    ),
  );

function hasTrustedComparison(row: ReturnType<typeof readRow>): boolean {
  const history = row?.families[APPROVAL_FAMILY];
  const comparison = row?.families.comparison;
  return (
    history?.coverage === "complete" &&
    history.trust === "trusted" &&
    history.revision === comparison?.revision &&
    comparison.trust === "trusted"
  );
}

/** Keep what a read says of a pull. Answers what the pull waited for until
 * then. */
export function recordPullReadiness(
  db: Queries,
  input: TrustedReadCommit,
  now: (() => number) | undefined,
): WaitsBefore {
  const {
    captured: { partition, target },
    pullReadiness,
    coverage,
    reads,
  } = input;
  const read = reads[0];
  if (!pullReadiness || read?.kind !== "forge")
    return { open: {}, atMs: 0, isWhole: false };
  const pull = read.observation;
  const sameBase = matchesOpeningBase(
    db,
    { partition, item: target },
    pull.approvalEvidence?.baseRef,
  );
  const { observedAtMs, headSha, baseSha } = pull;
  const complete =
    sameBase &&
    coverage === "complete" &&
    Boolean(headSha && baseSha) &&
    hasTrustedComparison(readRow(db, partition, target));
  const verdict = judgePull(pull, pullReadiness, complete);
  const ref = { partition, item: target };
  const waits = waitsBefore(db, ref, pull, coverage === "complete");
  // This read ends a run of failed ones, which the wait has to see first.
  const { wait: roundWait, checks } = roundWaitOfRead(
    db,
    ref,
    pull,
    pullReadiness,
    complete,
  );
  noteReadinessAttempt(db, input.captured, {
    atMs: observedAtMs,
    askedAtMs:
      input.readinessRequestAtMs === undefined
        ? observedAtMs
        : input.readinessRequestAtMs,
    failed: !complete || verdict.reasons.includes("evidence"),
  });
  const standing = standingObservation(db, input.captured, {
    pull,
    verdict,
    complete,
    readiness: pullReadiness,
  });
  const before = latestEvent(db, partition, FAMILY, target)?.body;
  const baseRef = pull.approvalEvidence?.baseRef;
  const ready = readySince(db, ref, waitOnBase(before, baseRef), {
    headSha,
    observedAtMs,
    isOpen: pull.state === "open",
    baseChanged: !sameBase,
    verdict,
    mergeState: pullReadiness.mergeState,
  });
  const quiet = isQuiet(verdict);
  const expiresAtMs = observedAtMs + lifetimeMs(quiet);
  const { nowMs } = decidedNow({ nowMs: observedAtMs }, now);
  // The feed wakes at this deadline for both a ready and a waiting verdict.
  const current =
    pull.state === "open" && observedAtMs <= nowMs && nowMs < expiresAtMs;
  appendEvent(db, {
    partition,
    family: FAMILY,
    entity: target,
    binding: target,
    occurredAtMs: observedAtMs,
    body: {
      authorityGeneration: generationOf(db),
      evidenceRevision: decidingRevision(db, partition),
      expiresAtMs,
      facts: pullReadiness,
      headSha,
      baseSha,
      baseRef,
      verdict,
      quiet,
      ...(roundWait ? { roundWait } : {}),
      ...carriedWaits(waits.open, checks, observedAtMs),
      ...reviewerReadFields(
        db,
        partition,
        target,
        pull,
        pullReadiness,
        complete,
      ),
      ...(standing ? { standing } : {}),
      ...(ready ? { ready } : {}),
    },
  });
  // Keep the changed comparison so a merge wish can end even if the pull
  // is later retargeted back. Only a merge into the recorded base can settle.
  if (!sameBase) {
    withholdPullReadiness(db, { partition, target });
    recordReviewerHealth(db, partition, pull, pullReadiness, nowMs, false);
    return waits;
  }
  db.run(sql`UPDATE source_item SET readiness_expires=${current ? expiresAtMs : null}
    WHERE p=${partition} AND item=${target}`);
  recordReviewerHealth(db, partition, pull, pullReadiness, nowMs, complete);
  settlePull(db, ref, pull.state, pullReadiness, observedAtMs);
  return waits;
}

const newestReadiness = (body: SQL) => sql`(SELECT ${body} FROM event_record
  WHERE p=i.p AND entity=i.item AND family=${FAMILY}
  ORDER BY revision DESC LIMIT 1)`;

/** The latest governed read of a pull in an alias named i. */
export const storedReadinessBody = newestReadiness(sql`body`);

/** An admitted review comment can expire before its containing pull read.
 * Only open pulls with potentially current readiness can change for this. */
export const expiredReviewPermissions = (
  fromMs: number,
  toMs: number,
  repositoryIds?: readonly WorkRepository[],
) =>
  sql`SELECT i.p AS partition,i.item FROM partition_head AS h
    CROSS JOIN source_item AS i ON i.p=h.p AND i.closed_ms IS NULL
    CROSS JOIN json_each(${newestReadiness(jsonOrNone(sql`body`))},'$.facts.reviewPermissionPoints') AS point
    WHERE h.p>='repo:' AND h.p<'repo;' AND i.source_kind='pull'
      AND ${repositoryIds ? within(repositoryIds) : sql`1`}
      AND i.readiness_expires>${fromMs}
      AND json_extract(point.value,'$.expiresAtMs')>${fromMs}
      AND json_extract(point.value,'$.expiresAtMs')<=${toMs}`;

/** The last governed read of a pull, and whether its facts are still what the
 * item says now. */
function lastRead(db: Queries, item: SourceItemView, nowMs: number) {
  const { partition, item: target, evidenceRevision, verification } = item;
  const event = latestEvent(db, partition, FAMILY, target);
  if (!event) return undefined;
  const gap = latestEvent(db, partition, "coverage-gap", target);
  const { expiresAtMs } = event.body;
  const isCurrent =
    event.body.evidenceRevision === evidenceRevision &&
    verification === "current" &&
    gap?.body.status !== "open" &&
    typeof expiresAtMs === "number" &&
    expiresAtMs > nowMs &&
    event.occurredAtMs <= nowMs;
  return { event, isCurrent };
}

/** When the latest governed read of a pull happened, current or not. */
export function lastReadAtMs(db: Queries, item: SourceItemView): number {
  return latestEvent(db, item.partition, FAMILY, item.item)?.occurredAtMs ?? 0;
}

/** What that read found about checks and reviewers. Work that already runs may
 * rest on one that is no longer fresh. */
export function readinessFacts(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
  mayBeOlder = false,
): PullReadinessFacts | undefined {
  const last = lastRead(db, item, nowMs);
  return last && (last.isCurrent || mayBeOlder)
    ? (last.event.body.facts as PullReadinessFacts)
    : undefined;
}

export function recordedVerdict(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
):
  | (PullJudgment & {
      readonly checkedAtMs?: number;
      readonly readySinceMs?: number;
    })
  | undefined {
  const last = lastRead(db, item, nowMs);
  if (!last) return undefined;
  const { event, isCurrent } = last;
  const { verdict, expiresAtMs } = event.body;
  if (
    !isCurrent ||
    event.body.authorityGeneration !== generationOf(db) ||
    item.readinessExpiresAtMs !== expiresAtMs ||
    !verdict ||
    typeof verdict !== "object"
  )
    return {
      reasons:
        item.mergeableState === "dirty"
          ? ["conflict", "evidence"]
          : ["evidence"],
      checks: null,
    };
  const { reasons, checks } = verdict as PullJudgment;
  const f = event.body.facts as PullReadinessFacts | undefined;
  const ok = f && event.body.headSha === item.headSha && !reasons?.length;
  const note = ok && checkNote(headChecks(f)?.optional, f.mergeState);
  return {
    checkedAtMs: event.occurredAtMs,
    ...waitFacts(event.body, item),
    ...fileFacts(event.body.facts, item),
    ...blockerFacts(verdict as PullJudgment),
    ...(note ? { readyCheckNote: note } : {}),
    reasons: Array.isArray(reasons)
      ? MERGE_REASONS.filter((reason) => reasons.includes(reason))
      : ["evidence"],
    checks:
      checks === "failed" || checks === "queued" || checks === "passed"
        ? checks
        : null,
  };
}

/** Stored names, where all of them are of the expected form. */
const namesOf = (value: unknown, most: number, longest: number) =>
  Array.isArray(value) &&
  value.length <= most &&
  value.every(
    (name) =>
      typeof name === "string" && name.length > 0 && name.length <= longest,
  )
    ? [...new Set<string>(value)]
    : [];

/** The failed checks, open findings and unread facts a stored verdict names.
 * An older verdict names none. */
function blockerFacts({
  failedChecks,
  openFindings,
  unread,
}: PullJudgment): Pick<
  PullJudgment,
  "failedChecks" | "openFindings" | "unread"
> {
  const names = namesOf(failedChecks, FAILED_CHECK_NAMES, 256);
  const findings = namesOf(
    openFindings,
    OPEN_FINDING_NAMES,
    OPEN_FINDING_LENGTH,
  );
  const facts = Array.isArray(unread)
    ? UNREAD_FACTS.filter((fact) => unread.includes(fact))
    : [];
  return {
    ...(names.length ? { failedChecks: names } : {}),
    ...(findings.length ? { openFindings: findings } : {}),
    ...(facts.length ? { unread: facts } : {}),
  };
}

function fileFacts(
  value: unknown,
  item: SourceItemView,
): Pick<
  PullJudgment,
  "changedFiles" | "files" | "fingerprint" | "checkDetails" | "headBranch"
> {
  const facts = value as PullReadinessFacts | undefined;
  const policy = facts?.policy;
  const changed = facts?.changedFiles;
  if (
    !changed ||
    changed.headSha !== item.headSha ||
    changed.baseSha !== item.baseSha ||
    !Array.isArray(changed.paths)
  )
    return {};
  const dashboard = policy?.dashboardMerge;
  return {
    changedFiles: changed,
    ...(facts?.headBranch ? { headBranch: facts.headBranch } : {}),
    ...(facts?.checks && facts.checks.length <= 100
      ? {
          checkDetails: facts.checks.map(({ name, required, status }) => ({
            name,
            required:
              required || policy?.requiredChecks.includes(name) === true,
            status,
          })),
        }
      : {}),
    ...(facts?.fingerprint ? { fingerprint: facts.fingerprint } : {}),
    ...(dashboard
      ? {
          files: {
            ...dashboard,
            paths: changed.paths,
            ...(changed.regularPaths
              ? { regularPaths: changed.regularPaths }
              : {}),
          },
        }
      : {}),
  };
}

/** The first read after `since` that saw another head or base branch, or a hold
 * label. It stays on record, so undoing the change does not undo the answer. */
export function comparisonEnd(
  db: Queries,
  { partition, item }: Pick<SourceItemView, "partition" | "item">,
  since: {
    evidenceRevision: number;
    headSha: string;
    baseRef: string;
    baseSha?: string;
  },
): "head-moved" | "base-changed" | "hold" | undefined {
  const { evidenceRevision, headSha, baseRef, baseSha } = since;
  return (
    first<{ reason: "head-moved" | "base-changed" | "hold" | null }>(
      db,
      sql`SELECT reason FROM (SELECT revision,CASE
        WHEN json_extract(body,'$.headSha')<>${headSha} THEN 'head-moved'
        WHEN json_extract(body,'$.baseRef')<>${baseRef} OR json_extract(body,'$.baseSha')<>${baseSha ?? null} THEN 'base-changed'
        WHEN EXISTS (SELECT 1 FROM json_each(body,'$.verdict.reasons') WHERE value='hold') THEN 'hold'
      END AS reason FROM event_record
      WHERE p=${partition} AND entity=${item} AND family=${FAMILY}
        AND json_extract(body,'$.evidenceRevision')>${evidenceRevision})
      WHERE reason IS NOT NULL ORDER BY revision LIMIT 1`,
    )?.reason ?? undefined
  );
}

/** Whether a read of the Hub's own after `sinceMs` saw the pull held by a
 * label, or saw it close or reopen. */
export function wasSeenStoppedSince(
  db: Queries,
  { partition, item }: SourceItemRef,
  sinceMs: number,
): boolean {
  return !!first(
    db,
    sql`SELECT 1 FROM event_record WHERE p=${partition} AND entity=${item}
      AND occurred_ms>${sinceMs} AND (family=${SETTLEMENT_FAMILY} OR (family=${FAMILY}
        AND EXISTS (SELECT 1 FROM json_each(body,'$.verdict.reasons') WHERE value='hold')))
      LIMIT 1`,
  );
}

/** Since when the Hub has not read a pull whose full reads fail, unless they
 * are answered and only lack evidence. */
function notReadFacts(
  db: Queries,
  item: SourceItemView,
  { since, next = null }: NonNullable<ReturnType<typeof unansweredReadiness>>,
) {
  const readAtMs = lastReadAtMs(db, item);
  return unreadSince(db, item, readAtMs) === undefined
    ? {}
    : { notRead: { sinceMs: readAtMs || since, nextAtMs: next } };
}

export function pullJudgment(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
):
  | (PullJudgment & {
      readonly checkedAtMs?: number;
      /** Since when it is ready to merge without a break. */
      readonly readySinceMs?: number;
      readonly unansweredAtMs?: number;
      readonly unansweredSinceMs?: number;
      /** Since when the Hub has not read the pull at all, and when the next
       * try is due, or null when nothing holds it. */
      readonly notRead?: {
        readonly sinceMs: number;
        readonly nextAtMs: number | null;
      };
    })
  | undefined {
  if (
    item.kind !== "pull" ||
    item.state === "closed" ||
    item.state === "merged"
  )
    return undefined;
  const unanswered = unansweredReadiness(
    db,
    { partition: item.partition, target: item.item },
    nowMs,
  );
  if (unanswered !== undefined)
    return {
      reasons: ["evidence"],
      checks: null,
      unansweredSinceMs: unanswered.since,
      ...(unanswered.asked === null
        ? {}
        : { unansweredAtMs: unanswered.asked }),
      ...notReadFacts(db, item, unanswered),
    };
  if (publisherBasePending(db, item.partition, item.approval?.baseRef))
    return { reasons: ["evidence"], checks: null };
  return recordedVerdict(db, item, nowMs);
}

/** The effect's settled proof names the number. The configured repository's
 * trusted reader still checks its stable repository and owner IDs. */
function openingWork(
  db: Queries,
  repo: string,
  number: number,
): readonly string[] {
  return db
    .all<{ work_id: string }>(sql`SELECT DISTINCT e.work_id FROM effect AS e
    WHERE ${openedPullEffect} AND ${openedPullNumber}=${String(number)}
      AND lower(json_extract(e.target_body,'$.repo'))=${repo.toLowerCase()}`)
    .map(({ work_id }) => work_id);
}

/** A due pull, and when it was last read, or null when it never was. */
interface DuePull extends CapturedTarget {
  readonly number: string;
  readonly readAtMs: number | null;
  /** Whether that read lacked a part of what its verdict needs. */
  readonly isInPart: boolean;
  readonly isClosed: boolean;
}

/** A due pull without a full read, and since when the Hub knows that it needs
 * one. */
export interface FirstRead extends CapturedTarget {
  readonly sinceMs: number;
  /** Whether a delivery made it due, one that no read has confirmed yet. */
  readonly delivered: boolean;
}

/** Whether some read of this pull found all that its verdict needs. A read
 * that lacks a part is on record too, and says so. */
const hadFullRead = (db: Queries, { partition, target }: SourceTarget) =>
  !!first(
    db,
    sql`SELECT 1 FROM event_record WHERE p=${partition} AND entity=${target}
      AND family=${FAMILY} AND NOT EXISTS (SELECT 1
        FROM json_each(body,'$.verdict.reasons') WHERE value='evidence')
      ORDER BY revision DESC LIMIT 1`,
  );

/** Since when each of these pulls waits: the earliest of its opening, its
 * takeover and the first try to read it. One without any of them has only just appeared. */
function waitingSince(
  db: Queries,
  partition: string,
  repo: string,
  targets: readonly string[],
  nowMs: number,
): (pull: DuePull) => number {
  const opened = new Map(
    db
      .all<{ number: string; at: bigint | null }>(
        sql`SELECT ${openedPullNumber} AS number,MIN(e.consumed_ms) AS at
          FROM effect AS e WHERE ${openedPullEffect}
            AND lower(json_extract(e.target_body,'$.repo'))=${repo.toLowerCase()}
          GROUP BY 1`,
      )
      .map(({ number, at }) => [number, at]),
  );
  const noted = new Map(
    db
      .all<{ target: string; at: bigint }>(
        sql`SELECT entity AS target,MIN(occurred_ms) AS at FROM event_record
          WHERE p=${partition} AND entity IN ${targets}
            AND family IN (${TAKEOVER_FAMILY},${READINESS_ATTEMPT},'coverage-gap')
          GROUP BY entity`,
      )
      .map(({ target, at }) => [target, at]),
  );
  return ({ number, target }) =>
    Math.min(
      nowMs,
      ...[opened.get(number), noted.get(target)].flatMap((at) =>
        at == null ? [] : [Number(at)],
      ),
    );
}

/** A check or pull delivery clears the expiry, which makes a quiet pull due. */
function duePulls(
  db: Queries,
  partition: string,
  repo: string,
  nowMs: number,
  authors: readonly string[],
  limit: number,
): readonly DuePull[] {
  // No pull-readiness writer creates a row whose binding differs from its item.
  return db
    .all<{
      number: string;
      watermark: bigint;
      readAtMs: bigint | null;
      lacking: bigint | null;
      state: string | null;
    }>(sql`
        WITH opened AS (
          SELECT DISTINCT ${openedPullNumber} AS number FROM effect AS e
          WHERE ${openedPullEffect} AND lower(json_extract(e.target_body,'$.repo'))=${repo.toLowerCase()}
          UNION ${takenNumbers(partition)}
          UNION ${authoredNumbers(partition, authors)}
        )
        SELECT o.number,COALESCE(f.latest,0) AS watermark,
          readiness.occurred_ms AS "readAtMs",i.source_state AS state,
          (SELECT MAX(1) FROM json_each(readiness.body,'$.verdict.reasons') WHERE value='evidence') AS lacking
        FROM opened AS o
        LEFT JOIN source_item AS i ON i.p=${partition}
          AND i.item=json_array('pull',CAST(o.number AS INTEGER))
        LEFT JOIN event_record AS readiness ON readiness.p=i.p AND readiness.entity=i.item
          AND readiness.family=${FAMILY} AND readiness.revision=(SELECT MAX(r.revision)
            FROM event_record AS r WHERE r.p=i.p AND r.entity=i.item AND r.family=${FAMILY})
        LEFT JOIN source_fence AS f ON f.p=${partition} AND f.target=json_array('pull',CAST(o.number AS INTEGER))
        LEFT JOIN event_record AS gap ON gap.p=${partition}
          AND gap.entity=json_array('pull',CAST(o.number AS INTEGER)) AND gap.family='coverage-gap'
          AND gap.revision=(SELECT MAX(g.revision) FROM event_record AS g
            WHERE g.p=${partition} AND g.entity=json_array('pull',CAST(o.number AS INTEGER)) AND g.family='coverage-gap')
        WHERE (i.source_state IS NULL OR i.source_state='open' OR (${unsettledMerge(partition)}) OR
          (i.source_state='closed' AND
            (SELECT MAX(occurred_ms) FROM event_record WHERE p=i.p AND entity=i.item AND family=${FAMILY} AND binding=i.item)
            <=${nowMs - 3_600_000}))
          AND (gap.body IS NULL OR json_extract(gap.body,'$.status')<>'open' OR
            json_extract(gap.body,'$.watermark')<COALESCE(f.latest,0) OR
            COALESCE(json_extract(gap.body,'$.holdUntilAtMs'),0)<=${nowMs})
          AND NOT (
            i.source_state IS 'open' AND i.readiness_expires IS NOT NULL
            AND COALESCE(readiness.occurred_ms,0)>${nowMs - QUIET_POLL_MS}
            AND json_extract(readiness.body,'$.quiet') IS 1)
        ORDER BY i.source_state IS 'closed',COALESCE(readiness.occurred_ms,0),o.number LIMIT ${limit}`)
    .flatMap(({ number, watermark, readAtMs, lacking, state }) =>
      /^[1-9]\d{0,14}$/.test(number)
        ? [
            {
              number,
              readAtMs: readAtMs === null ? null : Number(readAtMs),
              isInPart: lacking !== null,
              isClosed: state === "closed" || state === "merged",
              partition,
              target: pullItem(Number(number)),
              watermark: storedInteger(watermark, "pull poll watermark"),
            },
          ]
        : [],
    );
}

const capturedOf = ({
  partition,
  target,
  watermark,
}: DuePull): CapturedTarget => ({ partition, target, watermark });

export function pullReadinessOperations(db: Queries) {
  return {
    tracksPullReadiness: (repo: string, number: number) =>
      readQuery(() => openingWork(db, repo, number).length > 0),
    /** Whether an owner handed this pull request over. */
    isTakenOver: (workId: string) =>
      readQuery(() => takeoverOfWork(db, workId) !== undefined),
    /** Whether one of these authors opened this pull request, which is open. */
    isByAuthor: (
      partition: string,
      number: number,
      authors: readonly string[],
    ) =>
      readQuery(
        () =>
          !!first(
            db,
            sql`SELECT 1 FROM (${authoredNumbers(partition, authors)}) WHERE number=${String(number)}`,
          ),
      ),
    pullsToRead(
      partition: string,
      repo: string,
      nowMs: number,
      authors: readonly string[] = [],
    ): readonly SourceTarget[] {
      return readQuery(() =>
        duePulls(db, partition, repo, nowMs, authors, PULL_POLL_LIMIT).map(
          ({ target }) => ({ partition, target }),
        ),
      );
    },

    /** Capture the whole due set for a background poll. It reads a bounded
     * prefix, but a shared refusal can also hold the remaining pulls. */
    capturePullsToRead(
      partition: string,
      repo: string,
      nowMs: number,
      authors: readonly string[] = [],
    ) {
      return readQuery(() =>
        duePulls(db, partition, repo, nowMs, authors, -1).map(capturedOf),
      );
    },

    /** The due pulls that never had a full read, and what made them due. */
    firstPullReads(
      partition: string,
      repo: string,
      nowMs: number,
      authors: readonly string[] = [],
    ): readonly FirstRead[] {
      return readQuery(() => {
        const unread = duePulls(db, partition, repo, nowMs, authors, -1).filter(
          (pull) =>
            !pull.isClosed &&
            (pull.readAtMs === null ||
              (pull.isInPart && !hadFullRead(db, pull))),
        );
        if (unread.length === 0) return [];
        const targets = unread.map(({ target }) => target);
        const since = waitingSince(db, partition, repo, targets, nowMs);
        const delivered = unconfirmedDeliveries(db, partition, targets);
        return unread.map((pull) => ({
          ...capturedOf(pull),
          sinceMs: since(pull),
          delivered: delivered.has(pull.target),
        }));
      });
    },
  };
}

export function withholdPullReadiness(
  db: Queries,
  { partition, target }: SourceTarget,
) {
  const kept = first(
    db,
    sql`SELECT 1 FROM source_item WHERE p=${partition} AND item=${target}
    AND (readiness_expires IS NOT NULL OR EXISTS (SELECT 1 FROM event_record
      WHERE p=${partition} AND family=${FAMILY} AND entity=${target}))`,
  );
  if (kept)
    db.run(sql`UPDATE source_item SET readiness_expires=NULL,
    evidence_rev=${decidingRevision(db, partition)} WHERE p=${partition} AND item=${target}`);
}
