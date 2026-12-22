// A branch change retires the comparison, before any follow-up forge read.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Mutate,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";
import {
  appendEvent,
  decodeEvent,
  decidingRevision,
  latestEvent,
  type StoredEvent,
} from "./source-events.ts";
import type { CapturedTarget } from "./source-model.ts";
import { addInvalidation, latestWatermark } from "./source-fence.ts";

const FAMILY = "base-move";
const REPOSITORY = "repository";
const PUBLISHED_FAMILY = "publisher-base-move";

export interface BaseMove {
  readonly ref: string;
  readonly sha: string;
}

export const MERGEABILITY_PAGE = 50;

type OpenPull = {
  readonly item: string;
  readonly base_sha: string | null;
  readonly head_sha: string | null;
  readonly approval_base_ref: string | null;
  readonly mergeable_state: string | null;
  readonly pr_number: bigint;
  readonly readiness_expires: bigint | null;
};

export interface MergeabilityAnswer {
  readonly number: number;
  readonly base: string;
  readonly head: string;
  readonly ref: string;
  readonly state: string;
}

function retire(
  db: Queries,
  partition: string,
  target: string,
  state: string,
  move?: BaseMove,
) {
  db.run(sql`UPDATE source_item SET mergeable_state=${state},
    presence=json_set(presence,'$.mergeableState','value') || '',
    readiness_expires=NULL, evidence_rev=${decidingRevision(db, partition)}
    WHERE p=${partition} AND item=${target}`);
  addInvalidation(
    db,
    partition,
    target,
    canonicalJson({
      version: 1,
      kind: "mergeability",
      ...(move ? { move } : {}),
    }),
  );
}

export function invalidateBase(
  db: Queries,
  partition: string,
  move: BaseMove,
  observedAtMs: number,
) {
  const prior = db.all<{
    sha: string;
    occurred_ms: bigint;
  }>(sql`SELECT json_extract(body,'$.sha') AS sha, occurred_ms
    FROM event_record WHERE p=${partition} AND family=${FAMILY} AND entity=${REPOSITORY}
    AND json_extract(body,'$.ref')=${move.ref} ORDER BY revision DESC LIMIT 1`)[0];
  // A push and the merge that produced it often describe the same tip.
  if (prior && (prior.sha === move.sha || prior.occurred_ms > observedAtMs))
    return false;
  const pulls = db.all<{ item: string }>(sql`SELECT item FROM source_item
    WHERE p=${partition} AND closed_ms IS NULL AND source_kind='pull' AND source_state='open'
    AND (approval_base_ref=${move.ref} OR approval_base_ref IS NULL)`);
  if (pulls.length === 0) return false;
  appendEvent(db, {
    partition,
    family: FAMILY,
    entity: REPOSITORY,
    binding: REPOSITORY,
    occurredAtMs: observedAtMs,
    body: { ...move },
  });
  for (const { item } of pulls) retire(db, partition, item, "unknown", move);
  return true;
}

/** A comparison must include the last reported move, even if it started
 * after the notice and the forge returned an intervening tip. */
export function expectedBase(
  db: Queries,
  { partition, target }: CapturedTarget,
  ref: string,
) {
  return first<{ sha: string }>(
    db,
    sql`SELECT json_extract(n.delta,'$.move.sha') AS sha
    FROM invalidation AS n WHERE n.p=${partition} AND n.target=${target}
    AND CASE WHEN json_valid(n.delta) THEN json_extract(n.delta,'$.move.ref') END=${ref}
    AND n.watermark>COALESCE((SELECT t.watermark FROM invalidation AS t
      WHERE t.p=n.p AND t.target=n.target
      AND CASE WHEN json_valid(t.delta) THEN json_extract(t.delta,'$.trust') END='trusted'
      ORDER BY t.watermark DESC LIMIT 1),0)
    ORDER BY n.watermark DESC LIMIT 1`,
  )?.sha;
}

function openPulls(db: Queries, partition: string, after: string) {
  // recent_done indexes (p, closed_ms, item). An open pull has no landing date,
  // so this seeks past previous pages and skips the landed history.
  return db.all<OpenPull>(sql`SELECT item,base_sha,head_sha,approval_base_ref,mergeable_state,pr_number
    FROM source_item WHERE p=${partition} AND closed_ms IS NULL AND item>${after}
    AND source_kind='pull' AND source_state='open' ORDER BY item LIMIT ${MERGEABILITY_PAGE}`);
}

/** The work settlement and its obligation commit together. The repository
 * advances its own cursor in the same decision that retires the evidence. */
export function enqueuePublishedBaseMove(
  db: Queries,
  partition: string,
  move: BaseMove,
  at: number,
) {
  appendEvent(db, {
    partition: "work",
    family: PUBLISHED_FAMILY,
    entity: partition,
    binding: partition,
    occurredAtMs: at,
    body: { ...move },
  });
}

function publishedThrough(db: Queries, partition: string) {
  const through = latestEvent(db, partition, PUBLISHED_FAMILY, REPOSITORY)?.body
    .through;
  return typeof through === "number" ? through : 0;
}

export function applyPublishedBaseMoves(db: Queries, partition: string) {
  const through = publishedThrough(db, partition);
  const queued =
    db.all<StoredEvent>(sql`SELECT revision,occurred_ms,body FROM event_record
    WHERE p='work' AND family=${PUBLISHED_FAMILY} AND entity=${partition}
    AND revision>${through} ORDER BY revision LIMIT 32`);
  const last = queued.at(-1);
  if (!last) return unchanged;
  const moves = new Map<string, { sha: string; at: number }>();
  for (const row of queued) {
    const {
      occurredAtMs,
      body: { ref, sha },
    } = decodeEvent(row);
    if (typeof ref === "string" && typeof sha === "string")
      moves.set(ref, { sha, at: occurredAtMs });
  }
  for (const [ref, { sha, at }] of moves)
    invalidateBase(db, partition, { ref, sha }, at);
  appendEvent(db, {
    partition,
    family: PUBLISHED_FAMILY,
    entity: REPOSITORY,
    binding: REPOSITORY,
    occurredAtMs: Number(last.occurred_ms),
    body: { through: Number(last.revision) },
  });
  return changed;
}

export function baseMergeabilityOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
) {
  return {
    baseMoveRevision(partition: string) {
      return readQuery(
        () => latestEvent(db, partition, FAMILY, REPOSITORY)?.revision ?? 0,
      );
    },
    reconcilePublishedBaseMoves(partition: string) {
      const pending = readQuery(() => {
        const queued = latestEvent(db, "work", PUBLISHED_FAMILY, partition);
        return queued && queued.revision > publishedThrough(db, partition);
      });
      return pending
        ? mutate(partition, ["work"], (tx) =>
            applyPublishedBaseMoves(tx, partition),
          )
        : unchanged;
    },
    captureMergeability(partition: string, after: string) {
      return readQuery(() =>
        openPulls(db, partition, after).map((row) => {
          const target = { partition, target: row.item };
          const captured = {
            ...target,
            number: Number(row.pr_number),
            watermark: latestWatermark(db, target),
          };
          const ref = row.approval_base_ref;
          const sha = ref ? expectedBase(db, captured, ref) : undefined;
          return {
            ...captured,
            ...(ref && sha ? { expected: { ref, sha } } : {}),
          };
        }),
      );
    },
    recordMergeability(
      partition: string,
      batch: readonly (CapturedTarget & {
        readonly answer: MergeabilityAnswer;
      })[],
    ) {
      return mutate(partition, [], (tx) => {
        let updated = false;
        for (const captured of batch) {
          if (
            captured.partition !== partition ||
            latestWatermark(tx, captured) !== captured.watermark
          )
            continue;
          const { target, answer } = captured;
          const [row] =
            tx.all<OpenPull>(sql`SELECT base_sha,head_sha,approval_base_ref,mergeable_state,readiness_expires
            FROM source_item WHERE p=${partition} AND item=${target} AND source_state='open'
            AND pr_number=${answer.number}`);
          const expected = expectedBase(tx, captured, answer.ref);
          if (!row || (expected && expected !== answer.base)) continue;
          const sameComparison =
            row.base_sha === answer.base &&
            row.head_sha === answer.head &&
            row.approval_base_ref === answer.ref;
          if (
            row.mergeable_state === answer.state &&
            (sameComparison || row.readiness_expires === null)
          )
            continue;
          // A lightweight answer supplies mergeability. The next full read
          // certifies approvals, checks and files for the comparison.
          retire(tx, partition, target, answer.state);
          updated = true;
        }
        return updated ? changed : unchanged;
      });
    },
  };
}
