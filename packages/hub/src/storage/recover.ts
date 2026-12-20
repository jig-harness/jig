import { Database } from "bun:sqlite";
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
  safeInteger,
  storedInteger,
} from "./connection.ts";
import {
  canonicalJson,
  outstandingEffect,
  parseStoredJson,
} from "./records.ts";
import { recoveryRows } from "./row-changes.ts";

export interface HubRecoveryOptions {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  readonly expectedFence: RecoveryFence;
  readonly reason: "reconcile" | "restore";
  readonly now?: () => number;
  /** The cause, and the partition and entry it concerns when one is known. */
  readonly onFailure?: (error: unknown, context?: FailureContext) => void;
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

function decodeDecision(transition: string, seq?: number) {
  const body = parseStoredJson(transition);
  if (
    typeof body !== "object" ||
    !body ||
    !("serial" in body) ||
    !("opId" in body)
  )
    throw new RecoveryStopped("invalid-anchor-evidence", seq);
  const { serial, opId } = body;
  if (typeof serial !== "number" || !Number.isSafeInteger(serial) || serial < 1)
    throw new RecoveryStopped("invalid-anchor-evidence", seq);
  if (opId !== null && typeof opId !== "string")
    throw new RecoveryStopped("invalid-anchor-evidence", seq);
  let encoded: string;
  try {
    encoded = encodeDecision({ serial, opId });
  } catch {
    throw new RecoveryStopped("invalid-anchor-evidence", seq);
  }
  if (encoded !== transition)
    throw new RecoveryStopped("invalid-anchor-evidence", seq);
  return { serial, opId };
}

class RecoveryStopped extends Error {
  readonly code: Extract<RecoveryResult<never>, { ok: false }>["code"];
  /** The entry that stopped recovery, when it is not the one being checked. */
  readonly seq: number | undefined;

  constructor(code: RecoveryStopped["code"], seq?: number) {
    super(code);
    this.code = code;
    this.seq = seq;
  }
}

/** What recovery is checking, so whatever stops it can be reported with the
 * partition and the entry it concerns. */
class RecoveryPlace {
  context: FailureContext | undefined;

  at(partition: string, seq: number) {
    this.context = { partition, seq };
  }

  of(error: unknown): FailureContext | undefined {
    return this.context &&
      error instanceof RecoveryStopped &&
      error.seq !== undefined
      ? { ...this.context, seq: error.seq }
      : this.context;
  }
}

/** Where a partition stands, or without one the last decision this database
 * recorded: the entry to name when a failure concerns no other. */
export function appliedEntry(
  db: Queries,
  partition?: string,
): FailureContext | undefined {
  try {
    const row = first<{ p: string; seq: bigint }>(
      db,
      partition === undefined
        ? sql`SELECT p,applied_seq AS seq FROM partition_head
            WHERE op_id=(SELECT op_id FROM recovery_position WHERE singleton=1)`
        : sql`SELECT p,applied_seq AS seq FROM partition_head WHERE p=${partition}`,
    );
    return row && { partition: row.p, seq: Number(row.seq) };
  } catch {
    // A closed or damaged database cannot say, and the report goes out anyway.
    return partition === undefined ? undefined : { partition };
  }
}

function required<T>(result: RecoveryResult<T>): T {
  if (!result.ok) throw new RecoveryStopped(result.code, result.seq);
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

async function fencePrevious(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) {
  const previous = { ...options.expectedFence };
  if (
    !validFence(previous) ||
    previous.instanceId !== config.instance.instanceId
  )
    throw new RecoveryStopped("invalid-input");
  const fence = required(
    await options.coordinator.advanceFence(previous, options.reason),
  );
  if (
    !matchesFence(fence, {
      instanceId: previous.instanceId,
      coordinatorFenceToken: previous.coordinatorFenceToken + 1,
      recoveryEpoch:
        previous.recoveryEpoch + Number(options.reason === "restore"),
    }) ||
    !validFence(fence)
  )
    throw new RecoveryStopped("invalid-anchor-evidence");
  return Object.freeze({ ...fence });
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
      throw new RecoveryStopped("invalid-anchor-evidence", entry.seq);
    previous = entry;
  }
  if (!sameCheckpoint(previous, head))
    throw new RecoveryStopped("history-gap", previous.seq);
}

/** A partition is created in the independent log first. Copy those this
 * database misses, and refuse one that only this database has. */
async function adoptPartitions(
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  place: RecoveryPlace,
) {
  const missing = new Set(required(await log.readPartitions(fence)));
  for (const { p, seq } of db.all<{ p: string; seq: bigint }>(
    sql`SELECT p,applied_seq AS seq FROM partition_head`,
  )) {
    if (missing.delete(p)) continue;
    place.at(p, Number(seq));
    throw new RecoveryStopped("unknown-head");
  }
  for (const partition of missing) {
    place.at(partition, 0);
    insertPartition(db, partition);
  }
  return missing.size;
}

function localPositions(
  db: Queries,
  fence: RecoveryFence,
  place: RecoveryPlace,
) {
  const partitions = orderedPartitions(
    db.all<{ p: string }>(sql`SELECT p FROM partition_head`).map(({ p }) => p),
  );
  const heads = partitions.map((partition) => {
    place.context = { partition };
    const head = readHead(db, partition);
    place.at(partition, head?.sequence ?? 0);
    if (!head) throw new RecoveryStopped("unknown-head");
    return { partition, head, checkpoint: checkpoint(head) };
  });
  place.context = appliedEntry(db);
  const position = readPosition(db);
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
  const epoch = position ? Number(position.epoch) : 0;
  return { position: { serial, opId }, epoch, heads };
}

function verifyLocalEntry(
  local: ReturnType<typeof localPositions>["heads"][number],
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
  local: ReturnType<typeof localPositions>,
  place: RecoveryPlace,
) {
  const last = place.context;
  const { heads, position: localPosition } = local;
  const missing = [];
  const anchorHeads = new Map<string, RecoveryCheckpoint>();
  let latest: SerialPosition = { serial: 0, opId: null };
  const seenSerials = new Set<number>();
  for (const position of heads) {
    place.at(position.partition, position.checkpoint.seq);
    const tail = required(
      await log.readTail({
        ...fence,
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
    for (const entry of tail.entries)
      missing.push({
        entry,
        position: decodeDecision(entry.decidedTransition, entry.seq),
      });
    if (verified && verified.serial > latest.serial) latest = verified;
  }
  place.context = last;
  if (
    latest.serial !== localPosition.serial ||
    latest.opId !== localPosition.opId
  )
    throw new RecoveryStopped("checkpoint-mismatch");
  return { missing, anchorHeads };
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
function refuseStoredReasons(db: Queries) {
  const rows = db.all<{ arguments: string }>(
    sql`SELECT arguments FROM control_request`,
  );
  for (const { arguments: stored } of rows) {
    const body = parseStoredJson(stored);
    if (typeof body !== "object" || body === null || Array.isArray(body))
      continue;
    const { args } = body as { args?: unknown };
    if (
      "reason" in body ||
      (typeof args === "object" && args !== null && "reason" in args)
    )
      throw new RecoveryStopped("invalid-input");
  }
}

async function replay(
  sqlite: Database,
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  reason: HubRecoveryOptions["reason"],
  place: RecoveryPlace,
) {
  const adopted = await adoptPartitions(db, log, fence, place);
  const local = localPositions(db, fence, place);
  // A restore commits its new epoch and quarantine together. A database behind
  // the anchor's epoch is an older copy or a restore that never committed.
  if (reason === "reconcile" && local.epoch < fence.recoveryEpoch)
    throw new RecoveryStopped("restore-required");
  const { missing, anchorHeads } = await collectReplay(
    log,
    fence,
    local,
    place,
  );
  missing.sort((left, right) => left.position.serial - right.position.serial);
  // A coordinator stops at its first unconfirmed commit, so its own database
  // misses at most one decision or one added partition. A longer gap is an
  // older copy, which needs the epoch advance and quarantine of a restore.
  if (reason === "reconcile" && adopted + missing.length > 1) {
    const [oldest] = missing;
    if (oldest) place.at(oldest.entry.partition, oldest.entry.seq);
    throw new RecoveryStopped("restore-required");
  }
  const { position } = local;
  const rows = recoveryRows(sqlite);
  for (const { entry, position: decided } of missing) {
    place.at(entry.partition, entry.seq);
    if (
      decided.serial !== position.serial + 1 ||
      decided.opId !== position.opId
    )
      throw new RecoveryStopped("history-gap");
    rows.apply(entry.partition, entry.payload);
    advanceHead(db, entry.partition, entry, entry.opId);
    position.serial = decided.serial;
    position.opId = entry.opId;
  }
  place.context = appliedEntry(db);
  refuseStoredReasons(db);
  const markers = required(await log.readPurgeMarkers(fence));
  await repeatLostPurges(db, log, fence, markers);
  applyPurgeMarkers(db, markers);
  db.run(sql`INSERT INTO recovery_position (singleton,fence,epoch,serial,op_id)
    VALUES (1,${fence.coordinatorFenceToken},${fence.recoveryEpoch},${position.serial},${position.opId})
    ON CONFLICT(singleton) DO UPDATE SET fence=excluded.fence,epoch=excluded.epoch,serial=excluded.serial,op_id=excluded.op_id`);
  return { rows, anchorHeads };
}

export interface FailureContext {
  readonly partition?: string;
  readonly seq?: number;
}

export function diagnose(
  report: HubRecoveryOptions["onFailure"],
  error: unknown,
  context?: FailureContext,
) {
  try {
    report?.(error, context);
  } catch {
    /* Diagnostics cannot change the outcome. */
  }
}

/** Fence the old coordinator before locking or consulting the local store. */
export async function recoverDatabase(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) {
  let sqlite: Database | undefined;
  let reader: Database | undefined;
  const place = new RecoveryPlace();
  try {
    const fence = await fencePrevious(config, options);
    const connected = connect(config);
    sqlite = connected.sqlite;
    const { db } = connected;
    // Bun SQLite is synchronous. A busy wait could stall an in-process writer
    // awaiting the anchor. Refuse contention before append and let it finish.
    sqlite.run("PRAGMA busy_timeout=0");
    sqlite.run("BEGIN IMMEDIATE");
    const { rows, anchorHeads } = await replay(
      sqlite,
      db,
      options.log,
      fence,
      options.reason,
      place,
    );
    place.context = appliedEntry(db);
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
    const writer = sqlite;
    const capture = rows.capture();
    required(
      await options.log.withCurrentFence(fence, () => writer.run("COMMIT")),
    );
    reader = new Database(config.databasePath, {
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
      /** Each partition's independent head, read once and verified by replay. */
      anchorHeads,
    });
  } catch (error) {
    diagnose(options.onFailure, error, place.of(error));
    if (sqlite?.inTransaction) {
      try {
        sqlite.run("ROLLBACK");
      } catch (rollbackError) {
        diagnose(options.onFailure, rollbackError);
      }
    }
    reader?.close();
    sqlite?.close();
    return failure(
      error instanceof RecoveryStopped ? error.code : "unavailable",
    );
  }
}
