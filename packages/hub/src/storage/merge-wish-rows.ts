import type { MergeWish } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

export interface StoredMergeWish {
  readonly pullId: string;
  readonly repoId: string;
  readonly workId: string;
  /** Every work item whose hold or stop ends the wish. */
  readonly heldBy: readonly string[];
  readonly principalId: string;
  readonly grantRevision: number;
  readonly epoch: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly evidenceRevision: number;
  readonly protectedPathsDigest?: string;
  readonly wish: MergeWish;
}

function readRow(
  row: { body: string } | undefined,
): StoredMergeWish | undefined {
  if (!row) return undefined;
  const stored = parseStoredJson(row.body) as StoredMergeWish | undefined;
  if (!stored?.wish || canonicalJson(stored) !== row.body)
    throw new HubStorageError("invalid-database", "invalid stored merge wish");
  return stored;
}

export function readMergeWish(db: Queries, pullId: string) {
  return readRow(
    first<{ body: string }>(
      db,
      sql`SELECT body FROM merge_wish WHERE p='work' AND pull_id=${pullId}`,
    ),
  );
}

export function wishByRequest(db: Queries, requestId: string) {
  return readRow(
    first<{ body: string }>(
      db,
      sql`SELECT body FROM merge_wish WHERE p='work' AND request_id=${requestId}`,
    ),
  );
}

export function writeMergeWish(db: Queries, record: StoredMergeWish) {
  const {
    pullId,
    wish: { requestId },
  } = record;
  db.run(sql`INSERT INTO merge_wish(p,pull_id,request_id,body)
    VALUES ('work',${pullId},${requestId},${canonicalJson(record)})
    ON CONFLICT(p,pull_id) DO UPDATE SET request_id=excluded.request_id,body=excluded.body`);
}

/** End the live wishes of held work in the hold's own decision. */
export function endHeldWishes(
  db: Queries,
  target: string,
  endReason: "hold" | "stop",
) {
  const rows = db.all<{ body: string }>(sql`SELECT body FROM merge_wish
    WHERE p='work' AND json_extract(body,'$.wish.stage') IN ('waiting','checking','sending')
      AND EXISTS (SELECT 1 FROM json_each(body,'$.heldBy') WHERE value=${target}
        OR value IN (SELECT work_id FROM work_order WHERE p='work' AND target=${target}))`);
  for (const row of rows) {
    const stored = readRow(row);
    if (stored)
      writeMergeWish(db, {
        ...stored,
        wish: { ...stored.wish, stage: "ended", endReason },
      });
  }
}

/** The stored wish under the epoch and its time limit. `liveMergeWish` also
 * compares the pull request; a decision that acts on a wish needs that one. */
export function currentMergeWish(
  stored: StoredMergeWish,
  epoch: number,
  nowMs: number,
): MergeWish {
  const { wish } = stored;
  if (
    wish.stage === "verifying" ||
    wish.stage === "needs-person" ||
    wish.stage === "merged"
  )
    return wish;
  if (stored.epoch !== epoch) {
    const { settledAtMs: _settled, ...prior } = wish;
    return { ...prior, stage: "ended", endReason: "hub-restored" };
  }
  if (wish.stage === "ended") return wish;
  if (wish.endsAtMs <= nowMs)
    return {
      ...wish,
      stage: "ended",
      endReason: "time-limit",
      settledAtMs: wish.endsAtMs,
    };
  return wish;
}
