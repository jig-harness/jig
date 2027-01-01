// Scope: the Hub database's durable Push seed boundary and captured baseline,
// and the read view a decision transition inspection uses.
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { feedOperations, type FeedPosition } from "./feed.ts";
import type { RepairServing } from "./host-load.ts";
import { pushReadOperations } from "./push-reads.ts";
import { parseStoredJson } from "./records.ts";
import { workItemOperations } from "./work-items.ts";

/** One baseline entry captured at a seed boundary. */
export interface PushSeedEntry {
  readonly workId: string;
  readonly repoId: string;
  readonly expiresAtMs: number | null;
  readonly keys: readonly string[];
}

/** What one boundary captured, stored in the Hub database until the
 * companion store has sealed or applied it. */
export interface PushSeedCapture {
  readonly at: FeedPosition;
  readonly entries: readonly PushSeedEntry[];
}

export type PushTransitionReads = ReturnType<typeof pushReadOperations> &
  Pick<
    ReturnType<typeof feedOperations>,
    "escalatedEffectsOf" | "mergeWishOf"
  > &
  Pick<ReturnType<typeof workItemOperations>, "workItem">;

/** The Push transition inspection receives these reads for one work item. */
export type PushTransitionKeys = (
  reads: PushTransitionReads,
  workId: string,
  nowMs: number,
) => readonly string[];

const readOnlyDerived: Parameters<typeof feedOperations>[1] = async () => {
  throw new HubStorageError(
    "storage-error",
    "a transition inspection cannot write derived rows",
  );
};

/** The read view over one database or reader connection. */
export function pushTransitionReads(
  db: Queries,
  atMs: () => number,
  serves?: RepairServing,
): PushTransitionReads {
  const feed = feedOperations(db, readOnlyDerived);
  const { workItem } = workItemOperations(db, atMs, undefined, serves);
  return {
    ...pushReadOperations(db),
    escalatedEffectsOf: feed.escalatedEffectsOf,
    mergeWishOf: feed.mergeWishOf,
    workItem,
  };
}

export function readPushSeedCapture(db: Queries): PushSeedCapture | undefined {
  const row = first<{ serial: bigint; at_ms: bigint }>(
    db,
    sql`SELECT serial, at_ms FROM push_seed_boundary WHERE singleton=1`,
  );
  if (!row) return undefined;
  const entries = db
    .all<{
      work_id: string;
      repo_id: string;
      expires_at_ms: bigint | null;
      keys: string;
    }>(
      sql`SELECT work_id, repo_id, expires_at_ms, keys
          FROM push_seed_capture ORDER BY work_id`,
    )
    .map((stored): PushSeedEntry => {
      const keys = parseStoredJson(stored.keys);
      if (
        typeof stored.work_id !== "string" ||
        typeof stored.repo_id !== "string" ||
        !Array.isArray(keys) ||
        !keys.every((key): key is string => typeof key === "string")
      )
        throw new HubStorageError(
          "invalid-database",
          "invalid stored Push seed capture",
        );
      return {
        workId: stored.work_id,
        repoId: stored.repo_id,
        expiresAtMs:
          stored.expires_at_ms === null
            ? null
            : storedInteger(
                stored.expires_at_ms,
                "push_seed_capture.expires_at_ms",
              ),
        keys,
      };
    });
  return {
    at: {
      serial: storedInteger(row.serial, "push_seed_boundary.serial"),
      atMs: storedInteger(row.at_ms, "push_seed_boundary.at_ms"),
    },
    entries,
  };
}

/** Replace the durable capture in the open transaction. */
export function writePushSeedCapture(
  db: Queries,
  { at, entries }: PushSeedCapture,
): void {
  db.run(sql`DELETE FROM push_seed_capture`);
  db.run(sql`DELETE FROM push_seed_boundary`);
  db.run(
    sql`INSERT INTO push_seed_boundary(singleton,serial,at_ms)
        VALUES (1,${at.serial},${at.atMs})`,
  );
  for (const entry of entries)
    db.run(
      sql`INSERT INTO push_seed_capture(work_id,repo_id,expires_at_ms,keys)
          VALUES (${entry.workId},${entry.repoId},${entry.expiresAtMs},
            ${JSON.stringify(entry.keys)})`,
    );
}

/** Delete the durable capture in the open transaction. */
export function clearPushSeedCapture(db: Queries): boolean {
  const row = first<{ one: number }>(
    db,
    sql`SELECT 1 AS one FROM push_seed_boundary WHERE singleton=1`,
  );
  if (!row) return false;
  db.run(sql`DELETE FROM push_seed_capture`);
  db.run(sql`DELETE FROM push_seed_boundary`);
  return true;
}
