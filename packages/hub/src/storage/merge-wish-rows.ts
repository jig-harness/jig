import type { MergeWish } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

export interface StoredMergeWish {
  readonly pullId: string;
  readonly repoId: string;
  readonly workId: string;
  readonly principalId: string;
  readonly grantRevision: number;
  readonly epoch: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly evidenceRevision: number;
  readonly protectedPathsDigest?: string;
  readonly send?: {
    readonly reservation: string;
    readonly hostId: string;
    readonly evidence: string;
    readonly revision: number;
    readonly tries: number;
    readonly until: number;
    readonly identity: "app" | "publisher";
  };
  readonly wish: MergeWish;
}

export function readMergeWishRow(
  row: { body: string } | undefined,
): StoredMergeWish | undefined {
  if (!row) return undefined;
  const stored = parseStoredJson(row.body) as StoredMergeWish | undefined;
  if (!stored?.wish || canonicalJson(stored) !== row.body)
    throw new HubStorageError("invalid-database", "invalid stored merge wish");
  return stored;
}

export function readMergeWish(db: Queries, pullId: string) {
  return readMergeWishRow(
    first<{ body: string }>(
      db,
      sql`SELECT body FROM merge_wish WHERE p='work' AND pull_id=${pullId}`,
    ),
  );
}

export function wishByRequest(db: Queries, requestId: string) {
  return readMergeWishRow(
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

/** Read this inside the work decision before treating any instruction as live. */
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
