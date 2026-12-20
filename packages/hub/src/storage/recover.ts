import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm/sql";
import {
  addedPartitionKind,
  digestBytes,
  entryDigest,
  failure,
  matchesFence,
  success,
  validDigest,
  validFence,
  validPurgeMarker,
} from "../recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCheckpoint,
  type RecoveryCoordinatorPort,
  type RecoveryEntry,
  type RecoveryFence,
  type RecoveryPurgeMarker,
  type RecoveryResult,
  type RecoveryTail,
} from "../recovery-log/port.ts";
import {
  connect,
  first,
  type ListenerStorageConfig,
  orderedPartitions,
  type Queries,
  readHead,
  readStored,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { copyDatabase } from "./copy.ts";
import {
  admitAlone,
  inspectDatabase,
  runCommits,
  writeApplicationId,
} from "./origin.ts";
import {
  canonicalJson,
  outstandingEffect,
  parseStoredJson,
} from "./records.ts";
import { recoveryRows } from "./row-changes.ts";
import { HUB_APPLICATION_ID } from "./version.ts";

export interface HubRecoveryOptions {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  readonly expectedFence: RecoveryFence;
  readonly reason: "reconcile" | "restore";
  readonly now?: () => number;
  readonly onFailure?: (error: unknown) => void;
}

interface SerialPosition {
  readonly serial: number;
  readonly opId: string | null;
}

export function readPosition(db: Queries) {
  return first<{
    serial: bigint;
    op_id: string | null;
    fence: bigint;
    epoch: bigint;
  }>(
    db,
    sql`SELECT serial,op_id,fence,epoch FROM recovery_position WHERE singleton=1`,
  );
}

export function checkpoint(
  head: NonNullable<ReturnType<typeof readHead>>,
): RecoveryCheckpoint {
  if (
    head.sequence === 0 &&
    head.operationId === null &&
    head.entryDigest === null
  )
    return EMPTY_RECOVERY_CHECKPOINT;
  if (
    !head.operationId ||
    !head.entryDigest ||
    head.sequence === 0 ||
    !validDigest(head.entryDigest)
  )
    throw new RecoveryStopped("checkpoint-mismatch");
  return { seq: head.sequence, digest: head.entryDigest };
}

export function advanceHead(
  db: Queries,
  partition: string,
  head: RecoveryCheckpoint,
  opId: string,
) {
  db.run(
    sql`UPDATE partition_head SET applied_seq=${head.seq},op_id=${opId},entry_digest=${head.digest} WHERE p=${partition}`,
  );
}

/** Create the empty local head of a partition the independent log holds. */
export function insertPartition(db: Queries, partition: string) {
  const kind = addedPartitionKind(partition);
  if (!kind) throw new RecoveryStopped("invalid-anchor-evidence");
  db.run(
    sql`INSERT INTO partition_head(p,kind,applied_seq) VALUES (${partition},${kind},0)`,
  );
}

export function encodeDecision(position: SerialPosition) {
  return canonicalJson({ ...position, kind: "sqlite-redo-v1" });
}

function decodeDecision(transition: string) {
  const body = parseStoredJson(transition);
  if (
    typeof body !== "object" ||
    !body ||
    !("serial" in body) ||
    !("opId" in body)
  )
    throw new RecoveryStopped("invalid-anchor-evidence");
  const serial = safeInteger(body.serial, "decision serial", 1);
  const opId = body.opId;
  if (
    (opId !== null && typeof opId !== "string") ||
    encodeDecision({ serial, opId }) !== transition
  )
    throw new RecoveryStopped("invalid-anchor-evidence");
  return { serial, opId };
}

class RecoveryStopped extends Error {
  readonly code: Extract<RecoveryResult<never>, { ok: false }>["code"];

  constructor(code: RecoveryStopped["code"]) {
    super(code);
    this.code = code;
  }
}

function required<T>(result: RecoveryResult<T>): T {
  if (!result.ok) throw new RecoveryStopped(result.code);
  return result.value;
}

export function applyPurgeMarkers(
  db: Queries,
  markers: readonly RecoveryPurgeMarker[],
) {
  for (const { objectId, throughRevision } of markers) {
    if (!validPurgeMarker({ objectId, throughRevision }))
      throw new RecoveryStopped("invalid-anchor-evidence");
    db.run(sql`INSERT INTO applied_purge(object_id,through_rev) VALUES (${objectId},${throughRevision})
      ON CONFLICT(object_id) DO UPDATE SET through_rev=max(through_rev,excluded.through_rev)`);
  }
}

function fences(config: ListenerStorageConfig, options: HubRecoveryOptions) {
  const previous = { ...options.expectedFence };
  if (
    !validFence(previous) ||
    previous.instanceId !== config.instance.instanceId
  )
    throw new RecoveryStopped("invalid-input");
  const next: RecoveryFence = Object.freeze({
    instanceId: previous.instanceId,
    coordinatorFenceToken: previous.coordinatorFenceToken + 1,
    recoveryEpoch:
      previous.recoveryEpoch + Number(options.reason === "restore"),
  });
  return { previous, next };
}

async function fencePrevious(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) {
  const { previous, next } = fences(config, options);
  const fence = required(
    await options.coordinator.advanceFence(previous, options.reason),
  );
  if (!matchesFence(fence, next) || !validFence(fence))
    throw new RecoveryStopped("invalid-anchor-evidence");
  return next;
}

function sameCheckpoint(a: RecoveryCheckpoint, b: RecoveryCheckpoint) {
  return a.seq === b.seq && a.digest === b.digest;
}

function verifyChain(
  fence: RecoveryFence,
  partition: string,
  start: RecoveryCheckpoint,
  entries: readonly RecoveryEntry[],
  head: RecoveryCheckpoint,
) {
  let previous = start;
  for (const entry of entries) {
    if (
      entry.partition !== partition ||
      entry.instanceId !== fence.instanceId ||
      entry.version !== 1 ||
      !Number.isSafeInteger(entry.coordinatorFenceToken) ||
      entry.coordinatorFenceToken < 1 ||
      entry.coordinatorFenceToken >= fence.coordinatorFenceToken ||
      entry.seq !== previous.seq + 1 ||
      entry.expectedPrevSeq !== previous.seq ||
      entry.expectedPrevDigest !== previous.digest ||
      entryDigest(entry) !== entry.digest ||
      digestBytes(entry.payload) !== entry.payloadDigest
    )
      throw new RecoveryStopped("invalid-anchor-evidence");
    previous = entry;
  }
  if (!sameCheckpoint(previous, head)) throw new RecoveryStopped("history-gap");
}

/** What this database holds of each partition, and its place in the order. */
function localPositions(db: Queries) {
  const heads = db
    .all<{ p: string }>(sql`SELECT p FROM partition_head`)
    .flatMap(({ p }) => {
      const head = readHead(db, p);
      return head ? [{ partition: p, head }] : [];
    });
  return { heads, position: readPosition(db) };
}

type LocalPositions = ReturnType<typeof localPositions>;
type LocalHead = LocalPositions["heads"][number] & {
  readonly checkpoint: RecoveryCheckpoint;
};

/** A partition is created in the independent log first. Add those this
 * database misses, and refuse one that only this database has. */
function withAdopted(local: LocalPositions, anchored: readonly string[]) {
  const heads = new Map(local.heads.map((held) => [held.partition, held.head]));
  for (const p of heads.keys())
    if (!anchored.includes(p)) throw new RecoveryStopped("unknown-head");
  const adopted = anchored.filter((p) => !heads.has(p));
  for (const p of adopted) {
    if (!addedPartitionKind(p))
      throw new RecoveryStopped("invalid-anchor-evidence");
    heads.set(p, { sequence: 0, operationId: null, entryDigest: null });
  }
  const all = orderedPartitions([...heads.keys()]).map(
    (partition): LocalHead => {
      const head = heads.get(partition);
      if (!head) throw new RecoveryStopped("unknown-head");
      return { partition, head, checkpoint: checkpoint(head) };
    },
  );
  return { adopted, heads: all };
}

function verifyPosition(
  position: LocalPositions["position"],
  heads: readonly LocalHead[],
  fence: RecoveryFence,
) {
  const serial = position ? safeInteger(position.serial, "recovery serial") : 0;
  const opId = position?.op_id ?? null;
  if (
    heads.reduce((sum, { head }) => sum + head.sequence, 0) !== serial ||
    (opId !== null && !heads.some(({ head }) => head.operationId === opId)) ||
    (position &&
      (Number(position.fence) >= fence.coordinatorFenceToken ||
        Number(position.epoch) > fence.recoveryEpoch))
  )
    throw new RecoveryStopped("checkpoint-mismatch");
  return { serial, opId };
}

function verifyLocalEntry(
  local: LocalHead,
  entry: RecoveryTail["localEntry"],
  seenSerials: Set<number>,
): SerialPosition | undefined {
  if (local.checkpoint.seq === 0) return undefined;
  if (!entry || entry.opId !== local.head.operationId)
    throw new RecoveryStopped("checkpoint-mismatch");
  const { serial } = decodeDecision(entry.decidedTransition);
  if (seenSerials.has(serial) || serial < local.checkpoint.seq)
    throw new RecoveryStopped("checkpoint-mismatch");
  seenSerials.add(serial);
  return { serial, opId: entry.opId };
}

async function collectReplay(
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  current: RecoveryFence,
  heads: readonly LocalHead[],
  localPosition: SerialPosition,
) {
  const missing = [];
  const anchorHeads = new Map<string, RecoveryCheckpoint>();
  let latest: SerialPosition = { serial: 0, opId: null };
  const seenSerials = new Set<number>();
  for (const position of heads) {
    const tail = required(
      await log.readTail({
        ...current,
        partition: position.partition,
        localHead: position.checkpoint,
        includeLocalEntry: true,
      }),
    );
    verifyChain(
      fence,
      position.partition,
      position.checkpoint,
      tail.entries,
      tail.head,
    );
    anchorHeads.set(position.partition, tail.head);
    const verified = verifyLocalEntry(position, tail.localEntry, seenSerials);
    if (verified && verified.serial > latest.serial) latest = verified;
    for (const entry of tail.entries)
      missing.push({
        entry,
        position: decodeDecision(entry.decidedTransition),
      });
  }
  if (
    latest.serial !== localPosition.serial ||
    latest.opId !== localPosition.opId
  )
    throw new RecoveryStopped("checkpoint-mismatch");
  return { missing, anchorHeads };
}

/** Compare the local positions with the independent log and list, in order,
 * what this database misses. It only reads. A rehearsal reads the log under
 * the fence that is still current. */
async function planReplay(
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  reason: HubRecoveryOptions["reason"],
  local: LocalPositions,
  current = fence,
) {
  const { adopted, heads } = withAdopted(
    local,
    required(await log.readPartitions(current)),
  );
  const start = verifyPosition(local.position, heads, fence);
  // A restore commits its new epoch and quarantine together. A database behind
  // the anchor's epoch is an older copy or a restore that never committed.
  if (
    reason === "reconcile" &&
    Number(local.position?.epoch ?? 0) < fence.recoveryEpoch
  )
    throw new RecoveryStopped("restore-required");
  const { missing, anchorHeads } = await collectReplay(
    log,
    fence,
    current,
    heads,
    start,
  );
  // A coordinator stops at its first unconfirmed commit, so its own database
  // misses at most one decision or one added partition. A longer gap is an
  // older copy, which needs the epoch advance and quarantine of a restore.
  if (reason === "reconcile" && adopted.length + missing.length > 1)
    throw new RecoveryStopped("restore-required");
  missing.sort((left, right) => left.position.serial - right.position.serial);
  let position: SerialPosition = start;
  for (const { entry, position: decided } of missing) {
    if (
      decided.serial !== position.serial + 1 ||
      decided.opId !== position.opId
    )
      throw new RecoveryStopped("history-gap");
    position = { serial: decided.serial, opId: entry.opId };
  }
  return {
    adopted,
    entries: missing.map(({ entry }) => entry),
    position,
    anchorHeads,
  };
}

/**
 * An independent store brought back from a copy older than a purge holds the
 * evidence again. This database's own markers remove it once more.
 */
async function repeatLostPurges(
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  anchored: readonly RecoveryPurgeMarker[],
) {
  const covered = new Map(
    anchored.map(({ objectId, throughRevision }) => [
      objectId,
      throughRevision,
    ]),
  );
  const applied = db.all<{ object_id: string; through_rev: bigint }>(
    sql`SELECT object_id,through_rev FROM applied_purge ORDER BY object_id`,
  );
  for (const row of applied) {
    const marker = {
      objectId: row.object_id,
      throughRevision: storedInteger(
        row.through_rev,
        "applied_purge.through_rev",
        1,
      ),
    };
    if ((covered.get(marker.objectId) ?? 0) < marker.throughRevision)
      required(await log.purgeEvidence(fence, marker));
  }
}

/**
 * A database written before a request's reason moved out of its arguments
 * still holds the text, and a later release would append it to the log again.
 * It is refused whole, to be recreated with its log.
 */
function holdsReason(db: Queries): boolean {
  const rows = db.all<{ arguments: string }>(
    sql`SELECT arguments FROM control_request`,
  );
  return rows.some(({ arguments: stored }) => {
    const body = parseStoredJson(stored);
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return false;
    const { args } = body as { args?: unknown };
    return (
      "reason" in body ||
      (typeof args === "object" && args !== null && "reason" in args)
    );
  });
}

/** Read what a recovery needs from the log: the decisions this database misses
 * and the purge markers. A rehearsal reads under the fence still current. */
async function readReplay(
  { log, reason }: HubRecoveryOptions,
  fence: RecoveryFence,
  local: LocalPositions,
  current = fence,
) {
  const plan = await planReplay(log, fence, reason, local, current);
  const markers = required(await log.readPurgeMarkers(current));
  if (!markers.every(validPurgeMarker))
    throw new RecoveryStopped("invalid-anchor-evidence");
  return { ...plan, markers };
}

type Replay = Awaited<ReturnType<typeof readReplay>>;

/** Write what the database misses. This checks each row it replaces. */
function applyReplay(
  sqlite: Database,
  db: Queries,
  { adopted, entries, markers, position }: Replay,
  fence: RecoveryFence,
) {
  for (const partition of adopted) insertPartition(db, partition);
  const rows = recoveryRows(sqlite);
  for (const entry of entries) {
    rows.apply(entry.partition, entry.payload);
    advanceHead(db, entry.partition, entry, entry.opId);
  }
  if (holdsReason(db)) throw new RecoveryStopped("invalid-input");
  applyPurgeMarkers(db, markers);
  db.run(sql`INSERT INTO recovery_position (singleton,fence,epoch,serial,op_id)
    VALUES (1,${fence.coordinatorFenceToken},${fence.recoveryEpoch},${position.serial},${position.opId})
    ON CONFLICT(singleton) DO UPDATE SET fence=excluded.fence,epoch=excluded.epoch,serial=excluded.serial,op_id=excluded.op_id`);
  return rows;
}

/** Apply a replay to a copy that is then deleted. Only writing it proves that
 * the rows of this database are the ones that the log expects. */
function tryReplay(
  config: ListenerStorageConfig,
  alone: boolean,
  replay: Replay,
  fence: RecoveryFence,
) {
  const directory = mkdtempSync(`${config.databasePath}-rehearsal-`);
  const databasePath = join(directory, "hub.sqlite");
  try {
    copyDatabase(config.databasePath, databasePath, alone);
    writeApplicationId(databasePath, HUB_APPLICATION_ID);
    const { sqlite, db } = connect({ ...config, databasePath });
    try {
      sqlite.run("BEGIN IMMEDIATE");
      applyReplay(sqlite, db, replay, fence);
    } finally {
      sqlite.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function diagnose(
  report: HubRecoveryOptions["onFailure"],
  error: unknown,
) {
  try {
    report?.(error);
  } catch {
    /* Diagnostics cannot change the outcome. */
  }
}

function stopped(error: unknown) {
  return failure(error instanceof RecoveryStopped ? error.code : "unavailable");
}

/** Find out whether a recovery would succeed. It changes neither the database
 * nor the log, so a refusal disturbs no Hub that is serving. */
export async function rehearseRecovery(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
): Promise<RecoveryResult<void>> {
  try {
    const { previous, next } = fences(config, options);
    const files = inspectDatabase(config.databasePath);
    if (options.reason === "reconcile" && files.foreignLog)
      throw new RecoveryStopped("restore-required");
    const local = readStored(
      config,
      (db) => ({ ...localPositions(db), outdated: holdsReason(db) }),
      files.foreignLog ? files : undefined,
    );
    if (local.outdated) throw new RecoveryStopped("invalid-input");
    const replay = await readReplay(options, next, local, previous);
    if (replay.adopted.length + replay.entries.length)
      tryReplay(config, files.foreignLog, replay, next);
    return success(undefined);
  } catch (error) {
    diagnose(options.onFailure, error);
    return stopped(error);
  }
}

/** Fence the old coordinator before locking or consulting the local store. */
export async function recoverDatabase(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) {
  const { databasePath } = config;
  let sqlite: Database | undefined;
  let reader: Database | undefined;
  try {
    const fence = await fencePrevious(config, options);
    const files = inspectDatabase(databasePath);
    if (files.foreignLog) {
      if (options.reason === "reconcile")
        throw new RecoveryStopped("restore-required");
      admitAlone(databasePath);
    }
    const connected = connect(config);
    sqlite = connected.sqlite;
    const { db } = connected;
    // Bun SQLite is synchronous. A busy wait could stall an in-process writer
    // awaiting the anchor. Refuse contention before append and let it finish.
    sqlite.run("PRAGMA busy_timeout=0");
    const run = runCommits(
      sqlite,
      databasePath,
      fence.coordinatorFenceToken,
      files.main,
    );
    sqlite.run("BEGIN IMMEDIATE");
    const replay = await readReplay(options, fence, localPositions(db));
    const rows = applyReplay(sqlite, db, replay, fence);
    // This writes to the log, so no rehearsal can do it.
    await repeatLostPurges(db, options.log, fence, replay.markers);
    // Provisioning records no deadline, so zero marks a Hub's first start. It
    // holds admissions from then, as a restore does.
    const fresh = first<{ found: bigint }>(
      db,
      sql`SELECT 1 AS found FROM instance_root
        WHERE singleton=1 AND quarantine_until=0`,
    );
    if (options.reason === "restore" || fresh) {
      const now = safeInteger((options.now ?? Date.now)(), "quarantine start");
      const until = safeInteger(now + 360_000, "minimum quarantine deadline");
      // The quarantine rule tells restored effects by their consumption time,
      // so the deadline also covers a backup whose clock ran ahead.
      db.run(
        sql`UPDATE instance_root SET quarantine_until=max(quarantine_until,${until},
          COALESCE((SELECT max(consumed_ms)+1 FROM effect WHERE ${outstandingEffect}),0),
          COALESCE((SELECT max(expires_ms) FROM effect WHERE p='work'
            AND status='reserved'),0)) WHERE singleton=1`,
      );
    }
    const capture = rows.capture();
    required(await options.log.withCurrentFence(fence, () => run.commit()));
    reader = new Database(databasePath, {
      readonly: true,
      safeIntegers: true,
      strict: true,
    });
    return success({
      sqlite,
      db,
      reader,
      read: drizzle(reader),
      fence,
      capture,
      run,
      anchorHeads: replay.anchorHeads,
    });
  } catch (error) {
    diagnose(options.onFailure, error);
    reader?.close();
    if (sqlite?.inTransaction) {
      try {
        sqlite.run("ROLLBACK");
      } catch (rollbackError) {
        diagnose(options.onFailure, rollbackError);
      }
    }
    sqlite?.close();
    return stopped(error);
  }
}
