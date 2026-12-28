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

/** What a row of each table never holds. SQLite keeps text in a column for
 * numbers, and `purge_marker` names no other table. */
const damagedRow = {
  anchor_head: "typeof(p)<>'text'",
  recovery_payload: "FALSE",
  recovery_evidence: "typeof(object_id)<>'text' OR typeof(revision)<>'integer'",
  purge_marker:
    "typeof(object_id)<>'text' OR typeof(through_rev)<>'integer' OR typeof(recorded_ms)<>'integer'",
  recovery_run:
    "typeof(coordinator_fence_token)<>'integer' OR typeof(stopped_commits) NOT IN ('integer','null')",
  authority_advance:
    "typeof(authority_generation)<>'integer' OR typeof(coordinator_fence_token)<>'integer' OR typeof(recovery_epoch)<>'integer'",
};

/** Whether every row belongs to the one instance and has the types that the Hub
 * writes. The digests of the entries cover their own rows. */
function rowsAreWhole(db: Database, instanceId: string): boolean {
  return (
    Boolean(
      db
        .query(
          "SELECT 1 FROM log_home WHERE typeof(changes)='integer' AND changes>=0",
        )
        .get(),
    ) &&
    Object.entries(damagedRow).every(
      ([table, damaged]) =>
        !db
          .query<unknown, [string]>(
            `SELECT 1 FROM ${table} WHERE instance_id<>? OR ${damaged} LIMIT 1`,
          )
          .get(instanceId),
    )
  );
}

/** Whether nothing in a log or its copy is known to be damaged: SQLite's own
 * checks, every row's instance and types, every entry with its payload up to the
 * heads that the file names, and all other payloads and evidence. */
export function isWhole(db: Database, path: string): boolean {
  const [found] = db.query("PRAGMA integrity_check(1)").values();
  if (found?.[0] !== "ok") return false;
  if (db.query("PRAGMA foreign_key_check").get()) return false;
  const { fence } = readSingleCoordinator(db, path);
  const heads = readHeadsMap(db, fence.instanceId);
  return Boolean(
    heads &&
      rowsAreWhole(db, fence.instanceId) &&
      validCopySuffix(db, fence, new Map(), heads) &&
      digestsAreWhole(db),
  );
}
