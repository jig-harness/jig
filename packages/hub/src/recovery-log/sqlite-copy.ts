import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import anchorSchema from "./anchor.sql" with { type: "text" };
import {
  addedPartitionKind,
  type CoordinatorRow,
  decodeFence,
  decodeHead,
  failure,
  matchesFence,
  success,
  validText,
} from "./integrity.ts";
import payloadSchema from "./payload.sql" with { type: "text" };
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryFence,
  type RecoveryResult,
} from "./port.ts";
import { dropDraft, placeDraft, settleDraft } from "./sqlite-draft.ts";
import { validCopySuffix } from "./sqlite-entries.ts";
import { evidenceIsWhole } from "./sqlite-payloads.ts";
import fileSchema from "./sqlite.sql" with { type: "text" };
import {
  faultOf,
  identity,
  locate,
  noteChanged,
  noteChanging,
  noteFile,
  NoWholeLog,
  RecoveryLogFault,
  rewriteWal,
  syncDirectory,
} from "./sqlite-place.ts";

export interface SqliteConnection {
  readonly db: Database;
  close(): void;
}

export interface CopySupport {
  readonly applicationId: number;
  readonly formatVersion: number;
  readonly walFile: (path: string) => string;
  readonly connect: (path: string) => SqliteConnection;
  readonly countChanges: (db: Database) => number;
  readonly settledChanges: (path: string) => number | undefined;
}

const entryPageSize = 256;
const blobPageSize = 64;

interface HeadTableRow {
  readonly instance_id: string;
  readonly p: string;
  readonly seq: number | bigint;
  readonly digest: string;
}

interface EntryTableRow {
  readonly instance_id: string;
  readonly p: string;
  readonly seq: number | bigint;
  readonly coordinator_fence_token: number | bigint;
  readonly prev_seq: number | bigint;
  readonly prev_digest: string;
  readonly entry_digest: string;
  readonly version: number;
  readonly op_id: string;
  readonly retry_key: string | null;
  readonly payload_digest: string;
  readonly decided_transition: string;
}

interface PayloadTableRow {
  readonly instance_id: string;
  readonly digest: string;
  readonly bytes: Uint8Array;
}

interface EvidenceTableRow {
  readonly instance_id: string;
  readonly object_id: string;
  readonly revision: number | bigint;
  readonly digest: string;
  readonly bytes: Uint8Array;
}

interface PurgeTableRow {
  readonly instance_id: string;
  readonly object_id: string;
  readonly through_rev: number | bigint;
  readonly recorded_ms: number | bigint;
}

interface RunTableRow {
  readonly instance_id: string;
  readonly coordinator_fence_token: number | bigint;
  readonly stopped_commits: number | bigint | null;
}

interface AuthorityAdvanceRow {
  readonly instance_id: string;
  readonly authority_generation: number | bigint;
  readonly coordinator_fence_token: number | bigint;
  readonly recovery_epoch: number | bigint;
}

function readSingleCoordinator(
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

function readHeadsMap(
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

function headFits(
  older: RecoveryCheckpoint,
  newer: RecoveryCheckpoint | undefined,
  exact: boolean,
): boolean {
  if (!newer) return false;
  if (exact) return older.seq === newer.seq && older.digest === newer.digest;
  return older.seq <= newer.seq;
}

function headsArePrefix(
  olderHeads: ReadonlyMap<string, RecoveryCheckpoint>,
  newerHeads: ReadonlyMap<string, RecoveryCheckpoint>,
  exact: boolean,
): boolean {
  if (exact && olderHeads.size !== newerHeads.size) return false;
  for (const [partition, older] of olderHeads) {
    if (!headFits(older, newerHeads.get(partition), exact)) return false;
  }
  if (exact) return true;
  for (const partition of newerHeads.keys()) {
    if (!olderHeads.has(partition) && !addedPartitionKind(partition))
      return false;
  }
  return true;
}

function entryFields(row: EntryTableRow): readonly (string | number | null)[] {
  return [
    row.instance_id,
    row.p,
    Number(row.seq),
    Number(row.coordinator_fence_token),
    Number(row.prev_seq),
    row.prev_digest,
    row.entry_digest,
    row.version,
    row.op_id,
    row.retry_key,
    row.payload_digest,
    row.decided_transition,
  ];
}

function sameEntryRow(a: EntryTableRow, b: EntryTableRow): boolean {
  const left = entryFields(a);
  const right = entryFields(b);
  return left.every((value, index) => value === right[index]);
}

function countRows(db: Database, table: string): number {
  return Number(
    db.query(`SELECT COUNT(*) FROM ${table}`).values()[0]?.[0] ?? 0,
  );
}

function partitionEntriesMatch(
  older: Database,
  newer: Database,
  instanceId: string,
  partition: string,
  head: RecoveryCheckpoint,
): boolean {
  const select = `SELECT instance_id,p,seq,coordinator_fence_token,prev_seq,prev_digest,entry_digest,version,op_id,retry_key,payload_digest,decided_transition
    FROM recovery_entry WHERE instance_id=? AND p=? AND seq>? AND seq<=? ORDER BY seq LIMIT ${entryPageSize}`;
  const olderPage = older.query<
    EntryTableRow,
    [string, string, number, number]
  >(select);
  const newerPage = newer.query<
    EntryTableRow,
    [string, string, number, number]
  >(select);
  let cursor = 0;
  let lastDigest = EMPTY_RECOVERY_CHECKPOINT.digest;
  while (cursor < head.seq) {
    const left = olderPage.all(instanceId, partition, cursor, head.seq);
    const right = newerPage.all(instanceId, partition, cursor, head.seq);
    if (left.length === 0 || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      const a = left[i];
      const b = right[i];
      if (!a || !b || Number(a.seq) !== cursor + i + 1 || !sameEntryRow(a, b))
        return false;
      lastDigest = a.entry_digest;
    }
    cursor += left.length;
  }
  return lastDigest === head.digest;
}

function entriesArePrefix(
  older: Database,
  newer: Database,
  instanceId: string,
  olderHeads: ReadonlyMap<string, RecoveryCheckpoint>,
  exact: boolean,
): boolean {
  let expectedCount = 0;
  for (const head of olderHeads.values()) expectedCount += head.seq;
  if (countRows(older, "recovery_entry") !== expectedCount) return false;
  if (exact && countRows(newer, "recovery_entry") !== expectedCount)
    return false;
  for (const [partition, head] of olderHeads) {
    if (
      head.seq > 0 &&
      !partitionEntriesMatch(older, newer, instanceId, partition, head)
    )
      return false;
  }
  return true;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

function payloadsArePrefix(
  older: Database,
  newer: Database,
  instanceId: string,
  exact: boolean,
): boolean {
  const olderTotal = countRows(older, "recovery_payload");
  if (exact && countRows(newer, "recovery_payload") !== olderTotal)
    return false;
  const page = older.query<PayloadTableRow, [string, string]>(
    `SELECT instance_id,digest,bytes FROM recovery_payload WHERE instance_id=? AND digest>? ORDER BY digest COLLATE BINARY LIMIT ${blobPageSize}`,
  );
  const lookup = newer.query<{ bytes: Uint8Array }, [string, string]>(
    "SELECT bytes FROM recovery_payload WHERE instance_id=? AND digest=?",
  );
  let seen = 0;
  let cursor = "";
  for (;;) {
    const rows = page.all(instanceId, cursor);
    if (rows.length === 0) return seen === olderTotal;
    for (const row of rows) {
      const found = lookup.get(instanceId, row.digest);
      if (!found || !sameBytes(row.bytes, found.bytes)) return false;
      seen += 1;
      cursor = row.digest;
    }
  }
}

function authorityAdvancesArePrefix(
  older: Database,
  newer: Database,
  instanceId: string,
  exact: boolean,
): boolean {
  const query =
    "SELECT instance_id,authority_generation,coordinator_fence_token,recovery_epoch FROM authority_advance ORDER BY authority_generation";
  const left = older.query<AuthorityAdvanceRow, []>(query).all();
  const right = newer.query<AuthorityAdvanceRow, []>(query).all();
  if (exact ? left.length !== right.length : left.length > right.length)
    return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      !a ||
      !b ||
      a.instance_id !== instanceId ||
      b.instance_id !== instanceId ||
      Number(a.authority_generation) !== Number(b.authority_generation) ||
      Number(a.coordinator_fence_token) !== Number(b.coordinator_fence_token) ||
      Number(a.recovery_epoch) !== Number(b.recovery_epoch)
    )
      return false;
  }
  return true;
}

function readPurgeMap(
  db: Database,
  instanceId: string,
): Map<string, PurgeTableRow> | undefined {
  const rows = db
    .query<PurgeTableRow, []>(
      "SELECT instance_id,object_id,through_rev,recorded_ms FROM purge_marker ORDER BY object_id COLLATE BINARY",
    )
    .all();
  const markers = new Map<string, PurgeTableRow>();
  for (const row of rows) {
    if (row.instance_id !== instanceId) return undefined;
    markers.set(row.object_id, row);
  }
  return markers;
}

function purgesArePrefix(
  olderMarkers: ReadonlyMap<string, PurgeTableRow>,
  newerMarkers: ReadonlyMap<string, PurgeTableRow>,
  exact: boolean,
): boolean {
  if (exact && olderMarkers.size !== newerMarkers.size) return false;
  for (const [objectId, older] of olderMarkers) {
    const newer = newerMarkers.get(objectId);
    if (!newer) return false;
    const oldRev = Number(older.through_rev);
    const newRev = Number(newer.through_rev);
    if (exact) {
      if (
        oldRev !== newRev ||
        Number(older.recorded_ms) !== Number(newer.recorded_ms)
      )
        return false;
    } else if (oldRev > newRev) {
      return false;
    }
  }
  return true;
}

function evidenceRowFits(
  row: EvidenceTableRow,
  instanceId: string,
  found: { digest: string; bytes: Uint8Array } | null,
  newerMarkers: ReadonlyMap<string, PurgeTableRow>,
  exact: boolean,
): boolean {
  if (row.instance_id !== instanceId) return false;
  if (found)
    return found.digest === row.digest && sameBytes(row.bytes, found.bytes);
  if (exact) return false;
  const purged = newerMarkers.get(row.object_id);
  return Boolean(purged && Number(purged.through_rev) >= Number(row.revision));
}

function evidenceIsPrefix(
  older: Database,
  newer: Database,
  instanceId: string,
  newerMarkers: ReadonlyMap<string, PurgeTableRow>,
  exact: boolean,
): boolean {
  const olderTotal = countRows(older, "recovery_evidence");
  if (exact && countRows(newer, "recovery_evidence") !== olderTotal)
    return false;
  const page = older.query<EvidenceTableRow, [string, number]>(
    `SELECT instance_id,object_id,revision,digest,bytes FROM recovery_evidence
      WHERE (object_id > ?1) OR (object_id = ?1 AND revision > ?2)
      ORDER BY object_id COLLATE BINARY, revision LIMIT ${blobPageSize}`,
  );
  const lookup = newer.query<
    { digest: string; bytes: Uint8Array },
    [string, string, number]
  >(
    "SELECT digest,bytes FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
  );
  let seen = 0;
  let lastObject = "";
  let lastRev = 0;
  for (;;) {
    const rows = page.all(lastObject, lastRev);
    if (rows.length === 0) return seen === olderTotal;
    for (const row of rows) {
      const rev = Number(row.revision);
      const found = lookup.get(instanceId, row.object_id, rev);
      if (!evidenceRowFits(row, instanceId, found, newerMarkers, exact))
        return false;
      seen += 1;
      lastObject = row.object_id;
      lastRev = rev;
    }
  }
}

function runRowFits(
  older: RunTableRow,
  newer: RunTableRow,
  exact: boolean,
): boolean {
  const leftToken = Number(older.coordinator_fence_token);
  const rightToken = Number(newer.coordinator_fence_token);
  const leftStopped =
    older.stopped_commits === null ? null : Number(older.stopped_commits);
  const rightStopped =
    newer.stopped_commits === null ? null : Number(newer.stopped_commits);
  if (exact) return leftToken === rightToken && leftStopped === rightStopped;
  if (leftToken < rightToken) return true;
  return (
    leftToken === rightToken &&
    (leftStopped === null || leftStopped === rightStopped)
  );
}

function runIsPrefix(
  older: Database,
  newer: Database,
  instanceId: string,
  exact: boolean,
): boolean {
  const query =
    "SELECT instance_id,coordinator_fence_token,stopped_commits FROM recovery_run";
  const left = older.query<RunTableRow, []>(query).all();
  const right = newer.query<RunTableRow, []>(query).all();
  if (left.length > 1 || right.length > 1) return false;
  const [a] = left;
  const [b] = right;
  if (!a) return exact ? !b : true;
  if (!b || a.instance_id !== instanceId || b.instance_id !== instanceId)
    return false;
  return runRowFits(a, b, exact);
}

function fenceIsPrefix(
  olderFence: RecoveryFence,
  newerFence: RecoveryFence,
  exact: boolean,
): boolean {
  if (olderFence.instanceId !== newerFence.instanceId) return false;
  if (exact) return matchesFence(olderFence, newerFence);
  return (
    olderFence.coordinatorFenceToken <= newerFence.coordinatorFenceToken &&
    olderFence.recoveryEpoch <= newerFence.recoveryEpoch
  );
}

/** The checkpoints and fence of matching histories or a strict prefix. */
function logPrefix(
  older: Database,
  newer: Database,
  olderPath: string,
  newerPath: string,
  exact: boolean,
) {
  const { fence: olderFence } = readSingleCoordinator(older, olderPath);
  const { fence: newerFence } = readSingleCoordinator(newer, newerPath);
  if (!fenceIsPrefix(olderFence, newerFence, exact)) return undefined;
  const { instanceId } = olderFence;
  const olderHeads = readHeadsMap(older, instanceId);
  const newerHeads = readHeadsMap(newer, instanceId);
  const olderMarkers = readPurgeMap(older, instanceId);
  const newerMarkers = readPurgeMap(newer, instanceId);
  if (!olderHeads || !newerHeads || !olderMarkers || !newerMarkers)
    return undefined;
  const matches =
    headsArePrefix(olderHeads, newerHeads, exact) &&
    purgesArePrefix(olderMarkers, newerMarkers, exact) &&
    entriesArePrefix(older, newer, instanceId, olderHeads, exact) &&
    payloadsArePrefix(older, newer, instanceId, exact) &&
    authorityAdvancesArePrefix(older, newer, instanceId, exact) &&
    evidenceIsPrefix(older, newer, instanceId, newerMarkers, exact) &&
    runIsPrefix(older, newer, instanceId, exact);
  return matches ? { fence: newerFence, olderHeads, newerHeads } : undefined;
}

function syncEntries(source: Database, target: Database, instanceId: string) {
  const sourceHeads = source
    .query<HeadTableRow, [string]>(
      "SELECT instance_id,p,seq,digest FROM anchor_head WHERE instance_id=? ORDER BY p COLLATE BINARY",
    )
    .all(instanceId);
  const readTargetMax = target.query<
    { max_seq: number | bigint },
    [string, string]
  >(
    "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM recovery_entry WHERE instance_id=? AND p=?",
  );
  const readPage = source.query<EntryTableRow, [string, string, number]>(
    `SELECT instance_id,p,seq,coordinator_fence_token,prev_seq,prev_digest,entry_digest,version,op_id,retry_key,payload_digest,decided_transition
      FROM recovery_entry WHERE instance_id=? AND p=? AND seq>? ORDER BY seq LIMIT ${entryPageSize}`,
  );
  const insert = target.query(
    "INSERT OR IGNORE INTO recovery_entry VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  for (const head of sourceHeads) {
    let cursor = Number(readTargetMax.get(instanceId, head.p)?.max_seq ?? 0);
    const end = Number(head.seq);
    while (cursor < end) {
      const rows = readPage.all(instanceId, head.p, cursor);
      if (rows.length === 0) break;
      for (const row of rows) {
        insert.run(
          row.instance_id,
          row.p,
          row.seq,
          row.coordinator_fence_token,
          row.prev_seq,
          row.prev_digest,
          row.entry_digest,
          row.version,
          row.op_id,
          row.retry_key,
          row.payload_digest,
          row.decided_transition,
        );
        cursor = Number(row.seq);
      }
    }
  }
}

function syncPayloads(source: Database, target: Database, instanceId: string) {
  const readPage = source.query<PayloadTableRow, [string, string]>(
    `SELECT instance_id,digest,bytes FROM recovery_payload
      WHERE instance_id=? AND digest>? ORDER BY digest COLLATE BINARY LIMIT ${blobPageSize}`,
  );
  const exists = target.query<unknown, [string, string]>(
    "SELECT 1 FROM recovery_payload WHERE instance_id=? AND digest=?",
  );
  const insert = target.query(
    "INSERT OR IGNORE INTO recovery_payload VALUES (?,?,?)",
  );
  let cursor = "";
  for (;;) {
    const rows = readPage.all(instanceId, cursor);
    if (rows.length === 0) return;
    for (const row of rows) {
      if (!exists.get(instanceId, row.digest))
        insert.run(row.instance_id, row.digest, row.bytes);
      cursor = row.digest;
    }
  }
}

function syncEvidence(source: Database, target: Database, instanceId: string) {
  const existingKeys = target
    .query<{ object_id: string; revision: number | bigint }, [string]>(
      "SELECT object_id,revision FROM recovery_evidence WHERE instance_id=?",
    )
    .all(instanceId);
  const sourceHas = source.query<unknown, [string, string, number | bigint]>(
    "SELECT 1 FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
  );
  const remove = target.query(
    "DELETE FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
  );
  for (const key of existingKeys) {
    if (!sourceHas.get(instanceId, key.object_id, key.revision))
      remove.run(instanceId, key.object_id, key.revision);
  }
  const readPage = source.query<EvidenceTableRow, [string, string, number]>(
    `SELECT instance_id,object_id,revision,digest,bytes FROM recovery_evidence
      WHERE instance_id=?1 AND ((object_id > ?2) OR (object_id = ?2 AND revision > ?3))
      ORDER BY object_id COLLATE BINARY, revision LIMIT ${blobPageSize}`,
  );
  const targetHas = target.query<unknown, [string, string, number | bigint]>(
    "SELECT 1 FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
  );
  const insert = target.query(
    "INSERT INTO recovery_evidence VALUES (?,?,?,?,?)",
  );
  let lastObject = "";
  let lastRev = 0;
  for (;;) {
    const rows = readPage.all(instanceId, lastObject, lastRev);
    if (rows.length === 0) return;
    for (const row of rows) {
      if (!targetHas.get(instanceId, row.object_id, row.revision))
        insert.run(
          row.instance_id,
          row.object_id,
          row.revision,
          row.digest,
          row.bytes,
        );
      lastObject = row.object_id;
      lastRev = Number(row.revision);
    }
  }
}

function copyStateIntoTarget(
  source: Database,
  target: Database,
  coordinator: RecoveryFence,
  targetChanges: number,
) {
  const { instanceId, coordinatorFenceToken, recoveryEpoch } = coordinator;
  target.run(
    `INSERT INTO coordinator VALUES (?,?,?)
      ON CONFLICT(instance_id) DO UPDATE SET coordinator_fence_token=excluded.coordinator_fence_token,recovery_epoch=excluded.recovery_epoch`,
    [instanceId, coordinatorFenceToken, recoveryEpoch],
  );
  const heads = source
    .query<HeadTableRow, [string]>(
      "SELECT instance_id,p,seq,digest FROM anchor_head WHERE instance_id=? ORDER BY p COLLATE BINARY",
    )
    .all(instanceId);
  for (const head of heads) {
    target.run(
      `INSERT INTO anchor_head VALUES (?,?,?,?)
        ON CONFLICT(instance_id,p) DO UPDATE SET seq=excluded.seq,digest=excluded.digest`,
      [head.instance_id, head.p, head.seq, head.digest],
    );
  }
  syncEntries(source, target, instanceId);
  syncPayloads(source, target, instanceId);
  syncEvidence(source, target, instanceId);
  const markers = source
    .query<PurgeTableRow, [string]>(
      "SELECT instance_id,object_id,through_rev,recorded_ms FROM purge_marker WHERE instance_id=?",
    )
    .all(instanceId);
  for (const marker of markers) {
    target.run(
      `INSERT INTO purge_marker VALUES (?,?,?,?)
        ON CONFLICT(instance_id,object_id) DO UPDATE SET through_rev=excluded.through_rev,recorded_ms=excluded.recorded_ms`,
      [
        marker.instance_id,
        marker.object_id,
        marker.through_rev,
        marker.recorded_ms,
      ],
    );
  }
  target.run("DELETE FROM recovery_run");
  const run = source
    .query<RunTableRow, [string]>(
      "SELECT instance_id,coordinator_fence_token,stopped_commits FROM recovery_run WHERE instance_id=?",
    )
    .get(instanceId);
  if (run)
    target.run("INSERT INTO recovery_run VALUES (?,?,?)", [
      run.instance_id,
      run.coordinator_fence_token,
      run.stopped_commits,
    ]);
  const advances = source
    .query<AuthorityAdvanceRow, [string]>(
      "SELECT instance_id,authority_generation,coordinator_fence_token,recovery_epoch FROM authority_advance WHERE instance_id=? ORDER BY authority_generation",
    )
    .all(instanceId);
  for (const advance of advances) {
    target.run("INSERT OR IGNORE INTO authority_advance VALUES (?,?,?,?)", [
      advance.instance_id,
      advance.authority_generation,
      advance.coordinator_fence_token,
      advance.recovery_epoch,
    ]);
  }
  target.run("UPDATE log_home SET changes=?", [targetChanges]);
}

/** Checkpoint the copy's WAL into its main file and truncate the WAL when no
 * external reader holds an older snapshot. */
function checkpointCopyWal(
  copyDb: Database,
  copyPath: string,
  settledChanges: (path: string) => number | undefined,
): boolean {
  noteChanging(copyPath, settledChanges(copyPath) ?? 0);
  copyDb.query("PRAGMA wal_checkpoint(PASSIVE)").all();
  copyDb.run("PRAGMA busy_timeout=0");
  let truncated = false;
  try {
    const result = copyDb
      .query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
      .get();
    truncated = result?.busy === 0;
  } finally {
    copyDb.run("PRAGMA busy_timeout=2000");
  }
  noteChanged(copyPath);
  return truncated;
}

function rollbackQuietly(db: Database) {
  if (!db.inTransaction) return;
  try {
    db.run("ROLLBACK");
  } catch {
    // Transaction already ended.
  }
}

interface CopyPair {
  readonly primary: Database;
  readonly copy: Database;
  readonly primaryPath: string;
  readonly copyPath: string;
}

function begin(
  db: Database,
  path: string,
  command: "BEGIN" | "BEGIN IMMEDIATE",
) {
  try {
    db.run(command);
  } catch (error) {
    throw faultOf(error, path);
  }
}

function inCopyTransactions<T>(
  pair: CopyPair,
  command: "BEGIN" | "BEGIN IMMEDIATE",
  action: () => T,
): T {
  begin(pair.primary, pair.primaryPath, command);
  try {
    begin(pair.copy, pair.copyPath, command);
    return action();
  } finally {
    rollbackQuietly(pair.copy);
    rollbackQuietly(pair.primary);
  }
}

function compareCopySnapshots(
  { primary, copy, primaryPath, copyPath }: CopyPair,
  primaryChanges: number,
  copyChanges: number,
): RecoveryFence | RecoveryLogFault {
  if (copyChanges > primaryChanges) {
    const prefix = logPrefix(primary, copy, primaryPath, copyPath, false);
    return new RecoveryLogFault(
      prefix ? "log-behind-copy" : "log-replaced",
      copyPath,
    );
  }
  const exact = copyChanges === primaryChanges;
  const prefix = logPrefix(copy, primary, copyPath, primaryPath, exact);
  if (!prefix) return new RecoveryLogFault("log-replaced", copyPath);
  if (
    !exact &&
    !validCopySuffix(
      primary,
      prefix.fence,
      prefix.olderHeads,
      prefix.newerHeads,
    )
  )
    return new RecoveryLogFault("log-invalid", primaryPath);
  return prefix.fence;
}

/** Whether nothing in a log or its copy is known to be damaged: SQLite's own
 * check, every entry with its payload up to the heads that the file names, and
 * all evidence. */
export function isWhole(db: Database, path: string): boolean {
  const [found] = db.query("PRAGMA integrity_check(1)").values();
  if (found?.[0] !== "ok") return false;
  const { fence } = readSingleCoordinator(db, path);
  const heads = readHeadsMap(db, fence.instanceId);
  return Boolean(
    heads &&
      validCopySuffix(db, fence, new Map(), heads) &&
      evidenceIsWhole(db),
  );
}

/** Compare WAL snapshots without holding write locks. When their counters
 * differ, take the writer's locks in primary-then-copy order and recheck the
 * counters before acting. A commit between the snapshots can look like lag. */
export function reconcileCopyOnOpen(
  primary: Database,
  copy: Database,
  primaryPath: string,
  copyPath: string,
  {
    countChanges,
    settledChanges,
  }: Pick<CopySupport, "countChanges" | "settledChanges">,
): { readonly synced: boolean; readonly needsFold: boolean } {
  const pair = { primary, copy, primaryPath, copyPath };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { primaryChanges, copyChanges, result } = inCopyTransactions(
      pair,
      "BEGIN",
      () => {
        const primaryChanges = countChanges(primary);
        const copyChanges = countChanges(copy);
        const result = compareCopySnapshots(pair, primaryChanges, copyChanges);
        return { primaryChanges, copyChanges, result };
      },
    );
    if (primaryChanges === copyChanges) {
      if (result instanceof RecoveryLogFault) throw result;
      return { synced: false, needsFold: false };
    }
    const reconciled = inCopyTransactions(pair, "BEGIN IMMEDIATE", () => {
      if (
        countChanges(primary) !== primaryChanges ||
        countChanges(copy) !== copyChanges
      )
        return undefined;
      if (result instanceof RecoveryLogFault) throw result;
      rewriteWal(primaryPath); // The copy holds nothing the log could lose.
      rewriteWal(copyPath); // The fold below relies on all of it.
      try {
        copyStateIntoTarget(primary, copy, result, primaryChanges);
        copy.run("COMMIT");
        return {
          synced: true,
          needsFold: !checkpointCopyWal(copy, copyPath, settledChanges),
        };
      } catch (error) {
        throw faultOf(error, copyPath);
      }
    });
    if (reconciled) return reconciled;
  }
  throw new RecoveryLogFault("log-busy", primaryPath);
}

/** Bring an existing copy up to the log's state, keeping the copy's path,
 * identity and note. Refuses a copy that does not belong to this log or whose
 * history diverges. */
export function syncSqliteRecoveryCopyWith(
  sourceGiven: string,
  copyGiven: string,
  support: CopySupport,
) {
  let sourcePath = sourceGiven;
  let copyPath = copyGiven;
  let faultPath = sourceGiven;
  let source: SqliteConnection | undefined;
  let copy: SqliteConnection | undefined;
  try {
    sourcePath = locate(sourceGiven);
    faultPath = copyGiven;
    copyPath = locate(copyGiven);
    if (sourcePath === copyPath)
      throw new RecoveryLogFault("log-replaced", copyPath);
    faultPath = sourcePath;
    source = support.connect(sourcePath);
    faultPath = copyPath;
    copy = support.connect(copyPath);
    reconcileCopyOnOpen(source.db, copy.db, sourcePath, copyPath, support);
  } catch (error) {
    throw faultOf(error, faultPath);
  } finally {
    copy?.close();
    source?.close();
  }
}

function targetForNewCopy(
  targetGiven: string,
  sourcePath: string,
  walFile: (path: string) => string,
): string {
  const targetPath = join(
    realpathSync(dirname(targetGiven)),
    basename(targetGiven),
  );
  if (targetPath === sourcePath)
    throw new RecoveryLogFault("log-replaced", targetPath);
  if (existsSync(targetPath))
    throw new RecoveryLogFault("log-exists", targetPath);
  for (const left of [walFile(targetPath), noteFile(targetPath)])
    if (existsSync(left)) throw new RecoveryLogFault("log-leftovers", left);
  return targetPath;
}

function writeDraftCopy(
  sourceDb: Database,
  draft: string,
  targetPath: string,
  file: string,
  coordinator: RecoveryFence,
  targetChanges: number,
  support: Pick<CopySupport, "applicationId" | "formatVersion">,
) {
  using db = new Database(draft, { readwrite: true, create: false });
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA synchronous=FULL");
  db.run("PRAGMA foreign_keys=ON");
  db.run("PRAGMA secure_delete=ON");
  db.run(`PRAGMA application_id=${support.applicationId}`);
  db.run(`PRAGMA user_version=${support.formatVersion}`);
  db.transaction(() => {
    for (const schema of [anchorSchema, payloadSchema, fileSchema])
      db.exec(schema);
    db.run("INSERT INTO log_home VALUES (1,?,?,0)", [targetPath, file]);
    copyStateIntoTarget(sourceDb, db, coordinator, targetChanges);
  }).immediate();
  settleDraft(db, draft);
}

/** The fence under which a rebuilt log of this instance begins. */
function fenceAfter(
  { instanceId, coordinatorFenceToken, recoveryEpoch }: RecoveryFence,
  expected: string,
): RecoveryResult<RecoveryFence> {
  if (instanceId !== expected) return failure("unknown-head");
  if (
    coordinatorFenceToken >= Number.MAX_SAFE_INTEGER ||
    recoveryEpoch >= Number.MAX_SAFE_INTEGER
  )
    return failure("invalid-input");
  return success({
    instanceId,
    coordinatorFenceToken: coordinatorFenceToken + 1,
    recoveryEpoch: recoveryEpoch + 1,
  });
}

/** Build and atomically publish a copy of `sourceGiven` at `targetGiven`.
 * When `advanceForInstance` is given, the coordinator fence and recovery epoch
 * are advanced in the draft before the file is linked into place. */
export function buildCopyFromSource(
  sourceGiven: string,
  targetGiven: string,
  support: CopySupport,
  advanceForInstance?: string,
): RecoveryResult<RecoveryFence> {
  if (advanceForInstance !== undefined && !validText(advanceForInstance))
    return failure("invalid-input");
  let draft: string | undefined;
  let source: SqliteConnection | undefined;
  let faultPath = sourceGiven;
  try {
    const sourcePath = locate(sourceGiven);
    faultPath = targetGiven;
    const targetPath = targetForNewCopy(
      targetGiven,
      sourcePath,
      support.walFile,
    );
    faultPath = sourcePath;
    source = support.connect(sourcePath);
    source.db.run("BEGIN IMMEDIATE");
    const { fence } = readSingleCoordinator(source.db, sourcePath);
    let targetFence = fence;
    let targetChanges = support.countChanges(source.db);
    if (advanceForInstance !== undefined) {
      const advanced = fenceAfter(fence, advanceForInstance);
      if (!advanced.ok) return advanced;
      if (!isWhole(source.db, sourcePath))
        throw new RecoveryLogFault("log-invalid", sourcePath);
      targetFence = advanced.value;
      targetChanges += 1;
    }
    faultPath = targetPath;
    draft = `${targetPath}-draft-${randomUUID()}`;
    closeSync(openSync(draft, "wx", 0o600));
    locate(draft);
    const file = identity(draft);
    writeDraftCopy(
      source.db,
      draft,
      targetPath,
      file,
      targetFence,
      targetChanges,
      support,
    );
    rollbackQuietly(source.db);
    source.close();
    source = undefined;
    placeDraft(draft, targetPath, targetChanges);
    syncDirectory(targetPath);
    // Another process may open the file by now, so this note is written like
    // each later one.
    const placed = support.connect(targetPath);
    try {
      placed.db.transaction(() => noteChanged(targetPath)).immediate();
    } finally {
      placed.close();
    }
    draft = undefined;
    return success(targetFence);
  } catch (error) {
    if (draft) dropDraft(draft);
    const fault = faultOf(error, faultPath);
    // A log is rebuilt because there is none.
    throw advanceForInstance !== undefined && fault.code === "log-invalid"
      ? new NoWholeLog(fault)
      : fault;
  } finally {
    if (source) {
      rollbackQuietly(source.db);
      source.close();
    }
  }
}
