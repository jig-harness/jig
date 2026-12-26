// A viewer may restore one spent claim slot after an attempt ends. The slot
// and its request are recorded by the same recovered writer.
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import { holdsWork } from "./lapse.ts";
import { linkedPullOpen } from "./linked-pulls.ts";
import {
  adoptedRestMayStart,
  mergesBeforeRetry,
  restMayStart,
  takeoverInTheWay,
} from "./merged-rest.ts";
import { madeEffect, managedPulls } from "./publication.ts";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, refuse, storedInteger } from "./connection.ts";
import { canonicalJson, repoPartition } from "./records.ts";
import { repoHoldLabels } from "./repo-hold-labels.ts";
import { hasRetrySlot } from "./retry-slot.ts";
import { readUpToDate } from "./source-reads.ts";
import { retryInboxId, sourceItemOf, workIdOf } from "./work-id.ts";

export const HOLD_LABEL = "jig:hold";

/** An issue as the tracker shows it: closed, or held by a label. */
export function sourceIssue(tx: Queries, workId: string) {
  const ref = sourceItemOf(workId);
  if (!ref) return undefined;
  const row = first<{ repo: string | null; closed: bigint }>(
    tx,
    sql`SELECT i.repo,
      (NOT (i.closed_ms IS NULL AND i.source_state IS NOT 'closed' AND
        COALESCE(i.source_state='open' OR i.workflow IN ('backlogged','queued','in-progress'), 0))) AS closed
      FROM source_item i WHERE i.p=${ref.partition} AND i.item=${ref.item}
      AND i.source_kind='issue'`,
  );
  if (!row) return undefined;
  const labels = tx
    .all<{ value_text: string }>(
      sql`SELECT value_text FROM item_facet WHERE p=${ref.partition}
        AND item=${ref.item} AND facet='issue-label'`,
    )
    .map(({ value_text }) => value_text);
  const holdLabels = repoHoldLabels(tx, row.repo);
  const held =
    holdLabels === null || matchedHoldLabel(labels, holdLabels) !== undefined;
  return { ...ref, ...row, held };
}

interface PublicationObstacle {
  readonly code: "publication-unsettled" | "already-published";
  readonly merged?: true;
}

function pullLocationFor(
  tx: Queries,
  workId: string,
  publications: readonly { readonly number: string | null }[],
) {
  const issue = sourceIssue(tx, workId);
  const openedByNumber = new Map(
    (issue ? managedPulls(tx, issue) : []).map((one) => [
      one.pullId.split(":").at(-1),
      sourceItemOf(one.pullId),
    ]),
  );
  const fallbackPartition =
    issue?.repo &&
    repoPartition(issue.partition.slice("tracker:".length), issue.repo);
  return publications.map(({ number }) => {
    const pullRef = number ? openedByNumber.get(number) : undefined;
    const partition = pullRef?.partition ?? fallbackPartition;
    if (!partition || !number || !/^[1-9]\d{0,7}$/.test(number))
      return undefined;
    return {
      partition,
      target: pullRef?.item ?? canonicalJson(["pull", Number(number)]),
    };
  });
}

/** The pull requests that earlier attempts opened, each undefined while the
 * Hub cannot tell which one it is. */
export function publishedPulls(tx: Queries, workId: string) {
  const publications = tx.all<{ number: string | null }>(
    sql`SELECT coalesce(json_extract(evidence,'$.appliedProof.forgeRecordId'),
          json_extract(evidence,'$.operatorDecision.appliedEvidence.targetRef')) AS number
      FROM effect WHERE p='work' AND work_id=${workId} AND effect_kind='forge.write'
      AND json_extract(target_body,'$.action')='pr-open' AND ${madeEffect}`,
  );
  return pullLocationFor(tx, workId, publications);
}

/** What the pull requests of earlier attempts leave for a retry. */
interface PublicationStanding {
  /** There is one, so only a retry that was asked for starts the work. */
  readonly published: boolean;
  readonly obstacle?: PublicationObstacle;
  /** One of them was merged, so a retry goes on with the rest of the issue. */
  readonly mergedPart?: true;
}

/** A past publication is safe to retry only when its PR is known to be closed
 * without a merge, or was merged and its follow-up left the issue open.
 * Missing or overtaken evidence leaves it blocked. Every earlier attempt is
 * closed here, so a reservation it never consumed can no longer act, and a host
 * that died early may never give it up. */
function publicationStanding(
  tx: Queries,
  workId: string,
  nowMs: number,
): PublicationStanding {
  if (
    first(
      tx,
      sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND ${holdsWork} LIMIT 1`,
    )
  )
    return { published: true, obstacle: { code: "publication-unsettled" } };
  const pulls = publishedPulls(tx, workId);
  const published = pulls.length > 0;
  let blocked = false;
  let mergedPart = false;
  for (const location of pulls) {
    if (!location) {
      blocked = true;
      continue;
    }
    const { partition, target } = location;
    const pull = first<{ source_state: string | null; trust: string | null }>(
      tx,
      sql`SELECT source_state,json_extract(family_revision,'$.state.trust') AS trust
      FROM source_item WHERE p=${partition} AND item=${target} AND source_kind='pull'`,
    );
    if (pull?.source_state === "merged" && pull.trust === "trusted") {
      const pullId = workIdOf({ partition, item: target });
      if (!pullId || !restMayStart(tx, pullId, nowMs))
        return {
          published,
          obstacle: { code: "already-published", merged: true },
        };
      mergedPart = true;
      continue;
    }
    blocked ||=
      pull?.source_state !== "closed" ||
      !readUpToDate(tx, { partition, target });
  }
  // One that was handed over has no attempt that opened it.
  blocked ||= takeoverInTheWay(tx, workId, nowMs, false);
  if (blocked) return { published, obstacle: { code: "already-published" } };
  return mergedPart || takeoverInTheWay(tx, workId, nowMs, true)
    ? { published: true, mergedPart: true }
    : { published };
}

/** What keeps a granted retry from starting now. */
export const retryPublicationObstacle = (
  tx: Queries,
  workId: string,
  nowMs: number,
): PublicationObstacle | undefined =>
  publicationStanding(tx, workId, nowMs).obstacle ??
  (mergesBeforeRetry(tx, workId, nowMs).length > 0
    ? { code: "already-published", merged: true }
    : undefined);

/** A retry offer can wait for refreshed publication evidence. */
export function retrySlotObstacle(tx: Queries, workId: string, nowMs: number) {
  return hasRetrySlot(tx, workId)
    ? retryPublicationObstacle(tx, workId, nowMs)
    : undefined;
}

/** The attempt that a retry names: by its number, or by its Inbox item. */
interface NamedAttempt {
  readonly expectedInboxId?: unknown;
  readonly attempt?: unknown;
}

/** Why a retry is not about the newest attempt. */
function unshownAttempt(
  workId: string,
  newest: number,
  { expectedInboxId, attempt }: NamedAttempt,
) {
  if (expectedInboxId === undefined && attempt === undefined)
    return refuse("attempt-unnamed");
  const inbox = expectedInboxId ?? retryInboxId(workId, newest);
  return inbox === retryInboxId(workId, newest) &&
    (attempt ?? newest) === newest
    ? undefined
    : refuse("stale-revision");
}

/** Who asks for a retry, and when. */
interface Asking {
  readonly isPerson: boolean;
  readonly nowMs: number;
}

/** Whether an attempt that is still available leaves nothing to grant. A host
 * can give one back unspent. After a pull request, that starts nothing until a
 * person asks again, once. */
function availableSuffices(
  tx: Queries,
  workId: string,
  published: boolean,
  { isPerson, nowMs }: Asking,
): boolean {
  if (hasRetrySlot(tx, workId)) return true;
  return !(published || (isPerson && adoptedRestMayStart(tx, workId, nowMs)));
}

/** Whether a granted retry stands on a listed author's merge alone. Nothing else
 * but an earlier pull request lets one go past an available attempt. */
const restsOnAdoptedMerge = (remaining: bigint, published: boolean) =>
  remaining !== 0n && !published;

export function grantRetrySlot(
  tx: Queries,
  workId: string,
  named: NamedAttempt,
  asking: Asking,
) {
  const { isPerson, nowMs } = asking;
  const attempt = first<{
    attempt_no: bigint;
    terminal: string | null;
    remaining: bigint;
    isFollowup: bigint;
  }>(
    tx,
    sql`SELECT a.attempt_no,a.terminal,w.remaining,EXISTS (SELECT 1 FROM attempt_recovery AS r
        JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id WHERE r.p=a.p AND r.work_id=a.work_id
          AND r.attempt_no=a.attempt_no AND json_extract(o.payload,'$.followup') IS NOT NULL) AS isFollowup
      FROM work_order w JOIN attempt a ON a.p=w.p AND a.work_id=w.work_id WHERE w.p='work' AND w.work_id=${workId}
      ORDER BY a.attempt_no DESC LIMIT 1`,
  );
  const isPull = workId.startsWith("pull:");
  // The Hub itself decides whether a pull request gets another round. Only the
  // follow-up of its merge can be asked for again.
  if (isPull && attempt?.isFollowup !== 1n) return refuse("attempts-exhausted");
  if (!attempt) return refuse("retry-no-attempt");
  const number = storedInteger(attempt.attempt_no, "attempt number", 1);
  const unshown = unshownAttempt(workId, number, named);
  if (unshown) return unshown;
  if (attempt.terminal === null) return refuse("already-claimed");
  // A merge is followed up once.
  if (isPull && attempt.terminal === "completed")
    return refuse("already-published");
  const source = sourceIssue(tx, workId);
  if (source?.closed) return refuse("retry-issue-closed");
  if (source?.held) return refuse("work-held");
  const { published, obstacle, mergedPart } = publicationStanding(
    tx,
    workId,
    nowMs,
  );
  if (obstacle) return refuse(obstacle.code);
  if (mergedPart && !isPerson) return refuse("person-required");
  if (linkedPullOpen(tx, workId)) return refuse("pull-open");
  if (
    attempt.remaining !== 0n &&
    availableSuffices(tx, workId, published, asking)
  )
    return refuse("retry-slot-available");
  tx.run(
    sql`UPDATE work_order SET remaining=1 WHERE p='work' AND work_id=${workId}`,
  );
  return {
    ok: true,
    attempt: number,
    afterAdoptedMerge: restsOnAdoptedMerge(attempt.remaining, published),
  } as const;
}
