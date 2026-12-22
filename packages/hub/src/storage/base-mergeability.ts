// A branch change retires the comparison, before any follow-up forge read.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Mutate,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";
import { appendEvent, decidingRevision, latestEvent } from "./source-events.ts";
import type { CapturedTarget } from "./source-model.ts";
import { addInvalidation, latestWatermark } from "./source-fence.ts";

const FAMILY = "base-move";
const REPOSITORY = "repository";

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
  }>(sql`SELECT json_extract(body,'$.sha') AS sha
    FROM event_record WHERE p=${partition} AND family=${FAMILY} AND entity=${REPOSITORY}
    AND json_extract(body,'$.ref')=${move.ref} ORDER BY revision DESC LIMIT 1`)[0];
  // A push and the merge that produced it often describe the same tip.
  if (prior?.sha === move.sha) return false;
  const pulls = db.all<{ item: string }>(sql`SELECT item FROM source_item
    WHERE p=${partition} AND source_kind='pull' AND source_state='open'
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

/** The forge can reply with the old tip just after the event. An answer to
 * that comparison cannot settle the invalidation, even if it started later. */
export function oldBaseAfterMove(
  db: Queries,
  { partition, target }: CapturedTarget,
  ref: string,
  base: string,
) {
  return (
    db.all(sql`SELECT 1 FROM source_item AS i
    WHERE i.p=${partition} AND i.item=${target} AND i.base_sha=${base}
    AND (i.approval_base_ref IS NULL OR i.approval_base_ref=${ref})
    AND (SELECT json_extract(n.delta,'$.move.sha') FROM invalidation AS n
      WHERE n.p=i.p AND n.target=i.item AND json_extract(n.delta,'$.move.ref')=${ref}
      AND n.watermark>COALESCE((SELECT t.watermark FROM invalidation AS t
        WHERE t.p=i.p AND t.target=i.item AND json_extract(t.delta,'$.trust')='trusted'
        ORDER BY t.watermark DESC LIMIT 1),0)
      ORDER BY n.watermark DESC LIMIT 1)<>${base}`).length > 0
  );
}

function openPulls(db: Queries, partition: string, after: number) {
  return db.all<OpenPull>(sql`SELECT item,base_sha,head_sha,approval_base_ref,mergeable_state,pr_number
    FROM source_item WHERE p=${partition} AND source_kind='pull' AND source_state='open'
    AND pr_number>${after} ORDER BY pr_number LIMIT ${MERGEABILITY_PAGE}`);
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
    captureMergeability(partition: string, after: number) {
      return readQuery(() =>
        openPulls(db, partition, after).map((row) => {
          const target = { partition, target: row.item };
          return {
            ...target,
            number: Number(row.pr_number),
            watermark: latestWatermark(db, target),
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
          if (!row || oldBaseAfterMove(tx, captured, answer.ref, answer.base))
            continue;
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
