import { itemFacts } from "./item-facts.ts";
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
  readonly initialDraft?: boolean;
  readonly headBranch?: {
    readonly name: string;
    readonly repositoryId: string;
  };
  readonly send?: {
    readonly reservation: string;
    readonly hostId: string;
    readonly boot?: string;
    readonly retryAfter?: number;
    readonly preHandoffMisses?: number;
    readonly acknowledged?: {
      readonly actor: string;
      readonly checked: string;
      readonly atMs: number;
    };
    readonly evidence: string;
    readonly revision: number;
    readonly tries: number;
    readonly until: number;
    readonly identity: "app" | "publisher";
  };
  /** What ended a switch while its send was out. It counts once that send is
   * known not to have gone out. */
  readonly interrupted?: "hold" | "stop" | "human-gate";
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
  const known = itemFacts(db)?.wishes.get(pullId);
  if (known !== undefined)
    return readMergeWishRow(known === null ? undefined : { body: known });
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

/** A switch whose send may be out keeps its stage until GitHub answers. */
function endOrInterrupt(
  db: Queries,
  stored: StoredMergeWish,
  endReason: NonNullable<StoredMergeWish["interrupted"]>,
  settledAtMs?: number,
) {
  writeMergeWish(
    db,
    stored.wish.stage === "verifying"
      ? { ...stored, interrupted: endReason }
      : {
          ...stored,
          wish: {
            ...stored.wish,
            stage: "ended",
            endReason,
            ...(settledAtMs === undefined ? {} : { settledAtMs }),
          },
        },
  );
}

const interruptible = sql`(json_extract(body,'$.wish.stage') IN ('waiting','checking','sending')
  OR (json_extract(body,'$.wish.stage')='verifying' AND json_extract(body,'$.wish.mode')='when-ready'))`;

/** End the live wishes of held work in the hold's own decision. */
export function endHeldWishes(
  db: Queries,
  target: string,
  endReason: "hold" | "stop",
) {
  const rows = db.all<{ body: string }>(sql`SELECT body FROM merge_wish
    WHERE p='work' AND ${interruptible}
      AND EXISTS (SELECT 1 FROM json_each(body,'$.heldBy') WHERE value=${target}
        OR value IN (SELECT work_id FROM work_order WHERE p='work' AND target=${target}))`);
  for (const row of rows) {
    const stored = readMergeWishRow(row);
    if (stored) endOrInterrupt(db, stored, endReason);
  }
}

/** A newly recorded publication decision ends switches already in force. */
export function endWishesAtNewGate(db: Queries, workId: string, nowMs: number) {
  const rows = db.all<{ body: string }>(sql`SELECT body FROM merge_wish
    WHERE p='work' AND json_extract(body,'$.wish.mode')='when-ready'
    AND ${interruptible}
    AND json_extract(body,'$.wish.endsAtMs')>${nowMs}
    AND EXISTS (SELECT 1 FROM json_each(body,'$.heldBy') WHERE value=${workId})`);
  for (const row of rows) {
    const stored = readMergeWishRow(row);
    if (stored) endOrInterrupt(db, stored, "human-gate", nowMs);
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

/** The reason a sending host gave for leaving a merge waiting. It stays on the
 * request until the merge goes on or another reason replaces it. */
export function noteMergeWait(
  db: Queries,
  stored: StoredMergeWish,
  reason: string,
  host: string,
  { epoch, nowMs }: { readonly epoch: number; readonly nowMs: number },
): boolean {
  const wish = currentMergeWish(stored, epoch, nowMs);
  const waits =
    wish.stage === "waiting" ||
    (wish.stage === "sending" && (stored.send?.until ?? 0) <= nowMs);
  if (
    !waits ||
    (wish.waitReason?.reason === reason && wish.waitReason.host === host)
  )
    return false;
  writeMergeWish(db, {
    ...stored,
    wish: { ...stored.wish, waitReason: { reason, host } },
  });
  return true;
}

/** A merge that goes on, or ends, no longer waits for a reason. */
export function withoutWait(wish: MergeWish): MergeWish {
  const { waitReason: _, ...rest } = wish;
  return rest;
}
