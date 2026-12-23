import { observedQueries } from "./observed-queries.ts";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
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
  HubStorageError,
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
  type DatabaseFiles,
  inspectDatabase,
  runCommits,
} from "./origin.ts";
import {
  canonicalJson,
  outstandingEffect,
  parseStoredJson,
} from "./records.ts";
import {
  type FeedChange,
  feedChangeOf,
  recordFeedChange,
} from "./feed-changes.ts";
import { collectPushTransitions, recordPushTransitions } from "./push-reads.ts";
import { type PushTransitionKeys, pushTransitionReads } from "./push-seed.ts";
import { handoverUnproven } from "./rollout-handover.ts";
import { recoveryRows } from "./row-changes.ts";
import { keepStatements } from "./statements.ts";

export interface HubRecoveryOptions {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  readonly expectedFence: RecoveryFence;
  readonly reason: "reconcile" | "restore";
  readonly now?: () => number;
  /** What starts here: its package, and whether the last run ended cleanly. A
   * prepared handover to it goes on at once only when both prove it. */
  readonly start?: { readonly hubDigest: string; readonly cleanStop: boolean };
  /** The cause, and the partition and entry it concerns when one is known. */
  readonly onFailure?: (error: unknown, context?: FailureContext) => void;
  /** A rehearsal that succeeded shows what the recovery would leave. */
  readonly onRehearsed?: (read: Queries) => void;
  /** Inspects the work each replayed decision changed, so Push keeps the
   * first position of a transition recorded before a crash. */
  readonly pushTransitionKeys?: PushTransitionKeys;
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

/** The authority generation in force: that of the last restore in the log, or
 * before one the generation the Hub was provisioned with. */
async function currentGeneration(
  { instance }: ListenerStorageConfig,
  { coordinator }: HubRecoveryOptions,
) {
  const recorded = required(
    await coordinator.readAuthorityGeneration(instance.instanceId),
  );
  return recorded ?? instance.generation;
}

/** A restore commits its generation with its epoch, so only a copy can be at
 * an earlier one, and no database is ever ahead of the log. */
function verifyGeneration(
  { generation }: LocalPositions,
  current: number,
  reason: HubRecoveryOptions["reason"],
) {
  if (
    generation > current ||
    (reason === "reconcile" && generation !== current)
  )
    throw new RecoveryStopped("checkpoint-mismatch");
}

async function fencePrevious(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
  authorityGeneration: number,
) {
  const { previous, next } = fences(config, options);
  const fence = required(
    await options.coordinator.advanceFence(
      previous,
      options.reason === "restore" ? { authorityGeneration } : "reconcile",
    ),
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
      throw new RecoveryStopped("invalid-anchor-evidence", entry.seq);
    previous = entry;
  }
  if (!sameCheckpoint(previous, head))
    throw new RecoveryStopped("history-gap", previous.seq);
}

/** What this database holds of each partition, and its place in the order. */
function localPositions(db: Queries) {
  const heads = db
    .all<{ p: string }>(sql`SELECT p FROM partition_head`)
    .flatMap(({ p }) => {
      const head = readHead(db, p);
      return head ? [{ partition: p, head }] : [];
    });
  const root = first<{ generation: bigint }>(
    db,
    sql`SELECT generation FROM instance_root WHERE singleton=1`,
  );
  return {
    heads,
    position: readPosition(db),
    generation: storedInteger(root?.generation, "instance_root.generation", 1),
  };
}

type LocalPositions = ReturnType<typeof localPositions>;
type LocalHead = LocalPositions["heads"][number] & {
  readonly checkpoint: RecoveryCheckpoint;
};

/** A partition is created in the independent log first. Add those this
 * database misses, and refuse one that only this database has. */
function withAdopted(
  local: LocalPositions,
  anchored: readonly string[],
  place: RecoveryPlace,
) {
  const heads = new Map(local.heads.map((held) => [held.partition, held.head]));
  for (const [p, { sequence }] of heads) {
    if (anchored.includes(p)) continue;
    place.at(p, sequence);
    throw new RecoveryStopped("unknown-head");
  }
  const adopted = anchored.filter((p) => !heads.has(p));
  for (const p of adopted) {
    place.at(p, 0);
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
  place: RecoveryPlace,
) {
  // The last decision this database recorded is the entry to name.
  const last =
    position && heads.find(({ head }) => head.operationId === position.op_id);
  place.context = last && {
    partition: last.partition,
    seq: last.head.sequence,
  };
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
  place: RecoveryPlace,
) {
  const last = place.context;
  const missing = [];
  const anchorHeads = new Map<string, RecoveryCheckpoint>();
  let latest: SerialPosition = { serial: 0, opId: null };
  const seenSerials = new Set<number>();
  for (const position of heads) {
    place.at(position.partition, position.checkpoint.seq);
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

interface PlannedEntry {
  readonly entry: RecoveryEntry;
  readonly position: SerialPosition;
}

function walkChain(start: SerialPosition, items: readonly PlannedEntry[]) {
  let position: SerialPosition = start;
  for (const { entry, position: decided } of items) {
    if (
      decided.serial !== position.serial + 1 ||
      decided.opId !== position.opId
    )
      return { gap: entry, position };
    position = { serial: decided.serial, opId: entry.opId };
  }
  return { gap: undefined, position };
}

async function readPlanOnce(
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  reason: HubRecoveryOptions["reason"],
  local: LocalPositions,
  current: RecoveryFence,
  place: RecoveryPlace,
) {
  const { adopted, heads } = withAdopted(
    local,
    required(await log.readPartitions(current)),
    place,
  );
  const start = verifyPosition(local.position, heads, fence, place);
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
    place,
  );
  missing.sort((left, right) => left.position.serial - right.position.serial);
  // A coordinator stops at its first unconfirmed commit, so its own database
  // misses at most one decision or one added partition. A longer gap is an
  // older copy, which needs the epoch advance and quarantine of a restore.
  if (reason === "reconcile" && adopted.length + missing.length > 1) {
    const [oldest] = missing;
    if (oldest) place.at(oldest.entry.partition, oldest.entry.seq);
    throw new RecoveryStopped("restore-required");
  }
  return { adopted, start, missing, anchorHeads };
}

/** Compare the local positions with the independent log and list, in order,
 * what this database misses. It only reads. A rehearsal reads the log under
 * the fence that is still current. */
async function planReplay(
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  reason: HubRecoveryOptions["reason"],
  local: LocalPositions,
  current: RecoveryFence,
  place: RecoveryPlace,
) {
  const first = await readPlanOnce(log, fence, reason, local, current, place);
  const checked = walkChain(first.start, first.missing);
  if (!checked.gap)
    return {
      adopted: first.adopted,
      entries: first.missing.map(({ entry }) => entry),
      position: checked.position,
      anchorHeads: first.anchorHeads,
    };
  // A fenced recovery cannot race a live writer; reconcile allows at most one
  // missing decision. Only a restore rehearsal may see a cross-partition gap
  // from a live Hub writing between partition tail reads.
  const rehearsing =
    reason === "restore" &&
    current.coordinatorFenceToken < fence.coordinatorFenceToken;
  const cut = first.missing.at(-1)?.position.serial;
  if (!rehearsing || cut === undefined) {
    place.at(checked.gap.partition, checked.gap.seq);
    throw new RecoveryStopped("history-gap");
  }
  // Re-read strictly after the first pass. Every decision up to `cut` was
  // already committed before pass 1 finished, so any gap still present in that
  // prefix is real log damage rather than concurrent writes across partitions.
  const second = await readPlanOnce(log, fence, reason, local, current, place);
  const whole = walkChain(second.start, second.missing);
  if (!whole.gap)
    return {
      adopted: second.adopted,
      entries: second.missing.map(({ entry }) => entry),
      position: whole.position,
      anchorHeads: second.anchorHeads,
    };
  const settled = second.missing.filter(
    ({ position }) => position.serial <= cut,
  );
  const bounded = walkChain(second.start, settled);
  if (bounded.gap || bounded.position.serial !== cut) {
    const culprit = bounded.gap ?? checked.gap;
    place.at(culprit.partition, culprit.seq);
    throw new RecoveryStopped("history-gap");
  }
  return {
    adopted: second.adopted,
    entries: settled.map(({ entry }) => entry),
    position: bounded.position,
    anchorHeads: second.anchorHeads,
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
  place: RecoveryPlace,
  current = fence,
) {
  const plan = await planReplay(log, fence, reason, local, current, place);
  const markers = required(await log.readPurgeMarkers(current));
  if (!markers.every(validPurgeMarker))
    throw new RecoveryStopped("invalid-anchor-evidence");
  return { ...plan, markers };
}

type Replay = Awaited<ReturnType<typeof readReplay>>;

/** Write what the database misses. This checks each row it replaces. */
async function applyReplay(
  sqlite: Database,
  db: Queries,
  { adopted, entries, markers, position }: Replay,
  fence: RecoveryFence,
  place: RecoveryPlace,
  pushTransitionKeys?: PushTransitionKeys,
  nowMs = 0,
) {
  for (const partition of adopted) {
    place.at(partition, 0);
    insertPartition(db, partition);
  }
  const rows = recoveryRows(sqlite);
  const atMs = nowMs;
  for (const entry of entries) {
    place.at(entry.partition, entry.seq);
    let change: FeedChange | undefined;
    const serial = decodeDecision(entry.decidedTransition, entry.seq).serial;
    measureLoopWork(() => {
      rows.apply(entry.partition, entry.payload);
      change = feedChangeOf(rows.writes(entry.partition, entry.payload));
      recordFeedChange(db, serial, change);
      advanceHead(db, entry.partition, entry, entry.opId);
    });
    if (change && pushTransitionKeys) {
      const reads = pushTransitionReads(db, () => atMs);
      const keys = await collectPushTransitions(db, change, (workId) =>
        pushTransitionKeys(reads, workId, atMs),
      );
      measureLoopWork(() => recordPushTransitions(db, serial, keys));
    }
  }
  place.context = appliedEntry(db);
  if (holdsReason(db)) throw new RecoveryStopped("invalid-input");
  applyPurgeMarkers(db, markers);
  db.run(sql`INSERT INTO recovery_position (singleton,fence,epoch,serial,op_id)
    VALUES (1,${fence.coordinatorFenceToken},${fence.recoveryEpoch},${position.serial},${position.opId})
    ON CONFLICT(singleton) DO UPDATE SET fence=excluded.fence,epoch=excluded.epoch,serial=excluded.serial,op_id=excluded.op_id`);
  place.context = appliedEntry(db);
  return rows;
}

export interface FailureContext {
  readonly partition?: string;
  readonly seq?: number;
}

/** Apply a replay to a copy that is then deleted. Only writing it proves that
 * the rows of this database are the ones that the log expects. */
async function tryReplay(
  config: ListenerStorageConfig,
  { foreignLog, backup }: DatabaseFiles,
  replay: Replay,
  fence: RecoveryFence,
  place: RecoveryPlace,
  onRehearsed: HubRecoveryOptions["onRehearsed"],
  pushTransitionKeys?: PushTransitionKeys,
  nowMs?: number,
) {
  const directory = mkdtempSync(`${config.databasePath}-rehearsal-`);
  const databasePath = join(directory, "hub.sqlite");
  try {
    copyDatabase(config.databasePath, databasePath, foreignLog);
    admitAlone(databasePath, backup);
    const { sqlite, db } = connect({ ...config, databasePath });
    try {
      sqlite.run("BEGIN IMMEDIATE");
      await applyReplay(
        sqlite,
        db,
        replay,
        fence,
        place,
        pushTransitionKeys,
        nowMs,
      );
      onRehearsed?.(db);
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
  context?: FailureContext,
) {
  try {
    report?.(error, context);
  } catch {
    /* Diagnostics cannot change the outcome. */
  }
}

function stopped(error: unknown) {
  if (error instanceof RecoveryStopped) return failure(error.code);
  // Trying again cannot help a database that its log does not fit.
  return failure(
    error instanceof HubStorageError && error.code === "invalid-database"
      ? "checkpoint-mismatch"
      : "unavailable",
  );
}

/** Find out whether a recovery would succeed. It changes neither the database
 * nor the log, so a refusal disturbs no Hub that is serving. */
export async function rehearseRecovery(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
): Promise<RecoveryResult<void>> {
  const place = new RecoveryPlace();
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
    const replay = await readReplay(options, next, local, place, previous);
    const current = await currentGeneration(config, options);
    verifyGeneration(local, current, options.reason);
    if (replay.adopted.length + replay.entries.length)
      await tryReplay(
        config,
        files,
        replay,
        next,
        place,
        options.onRehearsed,
        options.pushTransitionKeys,
        options.now?.(),
      );
    else if (options.onRehearsed)
      readStored(
        config,
        options.onRehearsed,
        files.foreignLog ? files : undefined,
      );
    return success(undefined);
  } catch (error) {
    diagnose(options.onFailure, error, place.of(error));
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
  const place = new RecoveryPlace();
  try {
    const current = await currentGeneration(config, options);
    const restored = current + 1;
    const fence = await fencePrevious(config, options, restored);
    const files = inspectDatabase(databasePath);
    if (files.foreignLog) {
      if (options.reason === "reconcile")
        throw new RecoveryStopped("restore-required");
      admitAlone(databasePath, files.backup);
    }
    const connected = measureLoopWork(() => connect(config));
    sqlite = connected.sqlite;
    const db = observedQueries(connected.db);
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
    const local = localPositions(db);
    const replay = await readReplay(options, fence, local, place);
    verifyGeneration(local, current, options.reason);
    const now = safeInteger((options.now ?? Date.now)(), "quarantine start");
    const rows = await applyReplay(
      connected.sqlite,
      db,
      replay,
      fence,
      place,
      options.pushTransitionKeys,
      now,
    );
    // This writes to the log, so no rehearsal can do it.
    await repeatLostPurges(db, options.log, fence, replay.markers);
    if (options.reason === "restore") {
      db.run(
        sql`UPDATE instance_root SET generation=${restored} WHERE singleton=1`,
      );
      // A claim does not ask the registry, and the source of an offer may have
      // moved to another Hub since the backup.
      db.run(
        sql`UPDATE offer SET status='invalidated' WHERE p='work' AND status='pending'`,
      );
    }
    // Provisioning records no deadline, so zero marks a Hub's first start. It
    // holds admissions from then, as a restore does.
    const fresh = first<{ found: bigint }>(
      db,
      sql`SELECT 1 AS found FROM instance_root
        WHERE singleton=1 AND quarantine_until=0`,
    );
    if (
      options.reason === "restore" ||
      fresh ||
      handoverUnproven(db, options.start, now)
    ) {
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
    required(
      await options.log.withCurrentFence(fence, () =>
        measureLoopWork(() => run.commit()),
      ),
    );
    reader = new Database(databasePath, {
      readonly: true,
      safeIntegers: true,
      strict: true,
    });
    keepStatements(reader);
    return success({
      sqlite,
      db,
      reader,
      read: observedQueries(drizzle(reader)),
      fence,
      capture,
      writes: rows.writes,
      run,
      anchorHeads: replay.anchorHeads,
    });
  } catch (error) {
    diagnose(options.onFailure, error, place.of(error));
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
