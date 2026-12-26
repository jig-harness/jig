// Scope: whether a recovery log in a file, or its copy, is whole by itself.
import type { Database } from "bun:sqlite";
import { type CoordinatorRow, decodeFence, decodeHead } from "./integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryFence,
} from "./port.ts";
import { validCopySuffix } from "./sqlite-entries.ts";
import { digestsAreWhole } from "./sqlite-payloads.ts";
import { RecoveryLogFault } from "./sqlite-place.ts";

export interface HeadTableRow {
  readonly instance_id: string;
  readonly p: string;
  readonly seq: number | bigint;
  readonly digest: string;
}

export function readSingleCoordinator(
  db: Database,
  path: string,
): { readonly row: CoordinatorRow; readonly fence: RecoveryFence } {
  const rows = db
    .query<CoordinatorRow, []>(
      "SELECT instance_id,coordinator_fence_token,recovery_epoch FROM coordinator",
    )
    .all();
  const [row] = rows;
  if (rows.length !== 1 || !row)
    throw new RecoveryLogFault("log-invalid", path);
  const fence = decodeFence(row);
  if (!fence) throw new RecoveryLogFault("log-invalid", path);
  return { row, fence };
}

export function readHeadsMap(
  db: Database,
  instanceId: string,
): Map<string, RecoveryCheckpoint> | undefined {
  const rows = db
    .query<HeadTableRow, []>(
      "SELECT instance_id,p,seq,digest FROM anchor_head ORDER BY p COLLATE BINARY",
    )
    .all();
  const heads = new Map<string, RecoveryCheckpoint>();
  for (const row of rows) {
    if (row.instance_id !== instanceId) return undefined;
    const head = decodeHead(row);
    if (!head) return undefined;
    if (head.seq === 0 && head.digest !== EMPTY_RECOVERY_CHECKPOINT.digest)
      return undefined;
    heads.set(row.p, head);
  }
  return heads;
}

/** Whether nothing in a log or its copy is known to be damaged: SQLite's own
 * check, every entry with its payload up to the heads that the file names, and
 * all other payloads and evidence. */
export function isWhole(db: Database, path: string): boolean {
  const [found] = db.query("PRAGMA integrity_check(1)").values();
  if (found?.[0] !== "ok") return false;
  const { fence } = readSingleCoordinator(db, path);
  const heads = readHeadsMap(db, fence.instanceId);
  return Boolean(
    heads &&
      validCopySuffix(db, fence, new Map(), heads) &&
      digestsAreWhole(db),
  );
}
