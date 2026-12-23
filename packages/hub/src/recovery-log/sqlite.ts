import {
  addedPartitionKind,
  decodeHead,
  digestBytes,
  entryDigest,
  type EntryRow,
  failure,
  type HeadRow,
  success,
  synchronousValue,
  tailVerifier,
  validAdvance,
  validateAppend,
  validEvidenceKey,
  validFence,
  validPurgeMarker,
  validTail,
  validText,
} from "./integrity.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type ReadRecoveryTail,
  type RecordedRun,
  type RecoveryCheckpoint,
  type RecoveryCoordinatorPort,
  type RecoveryEvidence,
  type RecoveryFence,
  type RecoveryPurgeMarker,
  type RecoveryResult,
} from "./port.ts";
import {
  createSqliteRecoveryCopy,
  openLogFile,
  readFence,
  syncSqliteRecoveryCopy,
  type SqliteLogFile,
  type SqliteLogOptions,
} from "./sqlite-file.ts";

export {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  type SqliteLogOptions,
} from "./sqlite-file.ts";
export {
  LOG_FAULT_CODES,
  type LogFaultCode,
  RecoveryLogFault,
} from "./sqlite-place.ts";

const pageEntries = 256;
const defaultTailBytes = 512 * 1024 * 1024;

type Statements = SqliteLogFile["db"];

function readHead(
  db: Statements,
  instanceId: string,
  partition: string,
): RecoveryResult<RecoveryCheckpoint> {
  const row = db
    .query<HeadRow, [string, string]>(
      "SELECT seq,digest FROM anchor_head WHERE instance_id=? AND p=?",
    )
    .get(instanceId, partition);
  if (!row) return failure("unknown-head");
  const head = decodeHead(row);
  return head ? success(head) : failure("invalid-anchor-evidence");
}

function purgedThrough(
  db: Statements,
  instanceId: string,
  objectId: string,
): number {
  const row = db
    .query<{ through_rev: number }, [string, string]>(
      "SELECT through_rev FROM purge_marker WHERE instance_id=? AND object_id=?",
    )
    .get(instanceId, objectId);
  return row?.through_rev ?? 0;
}

function storePayload(
  db: Statements,
  { instanceId, payloadDigest, payload }: AppendRecoveryEntry,
): RecoveryResult<void> {
  db.run("INSERT INTO recovery_payload VALUES (?,?,?) ON CONFLICT DO NOTHING", [
    instanceId,
    payloadDigest,
    payload,
  ]);
  const stored = db
    .query<{ bytes: Uint8Array }, [string, string]>(
      "SELECT bytes FROM recovery_payload WHERE instance_id=? AND digest=?",
    )
    .get(instanceId, payloadDigest);
  return stored && digestBytes(stored.bytes) === payloadDigest
    ? success(undefined)
    : failure("payload-digest-mismatch");
}

function storeEvidence(
  db: Statements,
  instanceId: string,
  { objectId, revision, digest, bytes }: RecoveryEvidence,
): RecoveryResult<void> {
  if (purgedThrough(db, instanceId, objectId) >= revision)
    return failure("evidence-purged");
  db.run(
    "INSERT INTO recovery_evidence VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING",
    [instanceId, objectId, revision, digest, bytes],
  );
  const stored = readStoredEvidence(db, instanceId, objectId, revision);
  return stored?.digest === digest && digestBytes(stored.bytes) === digest
    ? success(undefined)
    : failure("payload-digest-mismatch");
}

const readStoredEvidence = (
  db: Statements,
  instanceId: string,
  objectId: string,
  revision: number,
) =>
  db
    .query<
      Pick<RecoveryEvidence, "digest" | "bytes">,
      [string, string, number]
    >(
      "SELECT digest,bytes FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
    )
    .get(instanceId, objectId, revision);

function storeEntry(
  db: Statements,
  request: AppendRecoveryEntry,
): RecoveryResult<RecoveryCheckpoint> {
  const { instanceId, partition, expectedPrevSeq, expectedPrevDigest, opId } =
    request;
  const head = readHead(db, instanceId, partition);
  if (!head.ok) return head;
  if (
    head.value.seq !== expectedPrevSeq ||
    head.value.digest !== expectedPrevDigest
  )
    return failure("checkpoint-mismatch");
  const known = db
    .query(
      "SELECT 1 FROM recovery_entry WHERE instance_id=? AND p=? AND op_id=?",
    )
    .get(instanceId, partition, opId);
  if (known) return failure("duplicate-operation");
  const seq = expectedPrevSeq + 1;
  const digest = entryDigest({ ...request, seq });
  db.run("INSERT INTO recovery_entry VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
    instanceId,
    partition,
    seq,
    request.coordinatorFenceToken,
    expectedPrevSeq,
    expectedPrevDigest,
    digest,
    request.version,
    opId,
    request.retryKey,
    request.payloadDigest,
    request.decidedTransition,
  ]);
  db.run("UPDATE anchor_head SET seq=?,digest=? WHERE instance_id=? AND p=?", [
    seq,
    digest,
    instanceId,
    partition,
  ]);
  return success({ seq, digest });
}

/** Every entry with its payload, a page at a time. */
function* storedEntries(
  db: Statements,
  instanceId: string,
  partition: string,
): Iterable<EntryRow> {
  const page = db.query<EntryRow, [string, string, number]>(
    `SELECT entry.*,payload.bytes FROM recovery_entry AS entry
      LEFT JOIN recovery_payload AS payload
        ON payload.instance_id=entry.instance_id AND payload.digest=entry.payload_digest
      WHERE entry.instance_id=? AND entry.p=? AND entry.seq>?
      ORDER BY entry.seq LIMIT ${pageEntries}`,
  );
  // No lower bound at first, so an entry below the first one is found.
  let cursor = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const rows = page.all(instanceId, partition, cursor);
    const last = rows.at(-1);
    if (!last) return;
    yield* rows;
    cursor = Number(last.seq);
  }
}

/** Verify every entry and payload from the first one on. Only those after the
 * caller's checkpoint stay in memory, and count towards `maxTailBytes`. */
function verifiedTail(
  db: Statements,
  request: ReadRecoveryTail,
  maxTailBytes: number,
) {
  const { instanceId, partition, localHead } = request;
  const head = readHead(db, instanceId, partition);
  if (!head.ok) return head;
  if (localHead.seq > head.value.seq)
    return failure("local-ahead", localHead.seq);
  const verifier = tailVerifier(request, head.value);
  let tailBytes = 0;
  for (const row of storedEntries(db, instanceId, partition)) {
    const checked = verifier.add(row);
    if (!checked.ok) return checked;
    const { seq, payload } = checked.value;
    if (seq > localHead.seq) tailBytes += payload.byteLength;
    if (tailBytes > maxTailBytes) return failure("tail-limit-exceeded", seq);
  }
  return verifier.finish();
}

/** Open the log as the Hub that serves. This handle cannot move the fence. */
export function openSqliteRecoveryLog(
  path: string,
  options: SqliteLogOptions = {},
): HostedRecoveryLog & Disposable {
  const { maxTailBytes = defaultTailBytes } = options;
  const file = openLogFile(path, options);
  const { db } = file;
  return {
    async append(request) {
      const invalid = validateAppend(request);
      if (invalid) return failure(invalid);
      const { instanceId, evidence } = request;
      return file.write(request, () => {
        const payload = storePayload(db, request);
        if (!payload.ok) return payload;
        const stored = evidence
          ? storeEvidence(db, instanceId, evidence)
          : success(undefined);
        return stored.ok ? storeEntry(db, request) : stored;
      });
    },
    async readTail(request) {
      return validTail(request)
        ? file.read(() => verifiedTail(db, request, maxTailBytes), request)
        : failure("invalid-input");
    },
    async readPartitions(expected) {
      return file.read(() => {
        const partitions = db
          .query<{ p: string }, [string]>(
            "SELECT p FROM anchor_head WHERE instance_id=? ORDER BY p COLLATE BINARY",
          )
          .all(expected.instanceId)
          .map(({ p }) => p);
        return partitions.every(validText)
          ? success(partitions)
          : failure("invalid-anchor-evidence");
      }, expected);
    },
    async addPartition(expected, partition) {
      if (!addedPartitionKind(partition)) return failure("invalid-input");
      const { instanceId } = expected;
      return file.write(expected, () => {
        const { changes } = db.run(
          "INSERT INTO anchor_head VALUES (?,?,0,?) ON CONFLICT DO NOTHING",
          [instanceId, partition, EMPTY_RECOVERY_CHECKPOINT.digest],
        );
        return changes === 1
          ? success(undefined)
          : failure("duplicate-operation");
      });
    },
    async recordRun(expected, stoppedCommits) {
      if (
        stoppedCommits !== null &&
        (!Number.isSafeInteger(stoppedCommits) || stoppedCommits < 0)
      )
        return failure("invalid-input");
      return file.write(expected, () => {
        db.run(
          `INSERT INTO recovery_run VALUES (?,?,?) ON CONFLICT(instance_id) DO UPDATE
            SET coordinator_fence_token=excluded.coordinator_fence_token,stopped_commits=excluded.stopped_commits`,
          [expected.instanceId, expected.coordinatorFenceToken, stoppedCommits],
        );
        return success(undefined);
      });
    },
    async withCurrentFence(expected, emit) {
      return file.hold(expected, () => synchronousValue(emit));
    },
    async readEvidence(expected, key) {
      if (!validEvidenceKey(key)) return failure("invalid-input");
      const { instanceId } = expected;
      const { objectId, revision } = key;
      return file.read(() => {
        if (purgedThrough(db, instanceId, objectId) >= revision)
          return success(undefined);
        const row = readStoredEvidence(db, instanceId, objectId, revision);
        if (!row) return success(undefined);
        return digestBytes(row.bytes) === row.digest
          ? success({ ...key, ...row })
          : failure("payload-digest-mismatch");
      }, expected);
    },
    async readPurgeMarkers(expected) {
      return file.read(() => {
        const markers = db
          .query<RecoveryPurgeMarker, [string]>(
            `SELECT object_id AS objectId,through_rev AS throughRevision FROM purge_marker
              WHERE instance_id=? ORDER BY object_id COLLATE BINARY`,
          )
          .all(expected.instanceId);
        return markers.every(validPurgeMarker)
          ? success(markers)
          : failure("invalid-anchor-evidence");
      }, expected);
    },
    async purgeEvidence(expected, marker) {
      if (!validPurgeMarker(marker)) return failure("invalid-input");
      const { instanceId } = expected;
      const { objectId, throughRevision } = marker;
      return file.write(expected, () => {
        db.run(
          `INSERT INTO purge_marker VALUES (?,?,?,?) ON CONFLICT(instance_id,object_id)
            DO UPDATE SET through_rev=max(through_rev,excluded.through_rev)`,
          [
            instanceId,
            objectId,
            throughRevision,
            Temporal.Now.instant().epochMilliseconds,
          ],
        );
        db.run(
          "DELETE FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision<=?",
          [instanceId, objectId, throughRevision],
        );
        file.emptyLog();
        return success(undefined);
      });
    },
    [Symbol.dispose]: file.close,
  };
}

/** Open the log as the operator's part of a start, which moves the fence. */
export function openSqliteRecoveryCoordinator(
  path: string,
  options: SqliteLogOptions = {},
): RecoveryCoordinatorPort & Disposable {
  const file = openLogFile(path, options);
  const { db } = file;
  const recordedGeneration = (instanceId: string) =>
    db
      .query<{ latest: number | null }, [string]>(
        "SELECT max(authority_generation) AS latest FROM authority_advance WHERE instance_id=?",
      )
      .get(instanceId)?.latest ?? undefined;
  /** Read what the log holds of an instance that it knows. */
  const known = <T>(instanceId: string, read: () => T): RecoveryResult<T> =>
    validText(instanceId)
      ? file.read(() => {
          const fence = readFence(db, instanceId);
          return fence.ok ? success(read()) : fence;
        })
      : failure("invalid-input");
  return {
    async readCoordinator(instanceId) {
      return validText(instanceId)
        ? file.read(() => readFence(db, instanceId))
        : failure("invalid-input");
    },
    async readRun(instanceId) {
      return known(
        instanceId,
        () =>
          db
            .query<RecordedRun, [string]>(
              `SELECT coordinator_fence_token AS coordinatorFenceToken,stopped_commits AS stoppedCommits
                FROM recovery_run WHERE instance_id=?`,
            )
            .get(instanceId) ?? undefined,
      );
    },
    async readAuthorityGeneration(instanceId) {
      return known(instanceId, () => recordedGeneration(instanceId));
    },
    async advanceFence(expected, advance) {
      if (!validAdvance(expected, advance)) return failure("invalid-input");
      const restoring = advance !== "reconcile";
      const { instanceId } = expected;
      const next = {
        instanceId,
        coordinatorFenceToken: expected.coordinatorFenceToken + 1,
        recoveryEpoch: expected.recoveryEpoch + Number(restoring),
      };
      return file.commit(expected, () => {
        if (restoring) {
          const { authorityGeneration } = advance;
          if ((recordedGeneration(instanceId) ?? 0) >= authorityGeneration)
            return failure("invalid-input");
          db.run("INSERT INTO authority_advance VALUES (?,?,?,?)", [
            instanceId,
            authorityGeneration,
            next.coordinatorFenceToken,
            next.recoveryEpoch,
          ]);
        }
        db.run(
          "UPDATE coordinator SET coordinator_fence_token=?,recovery_epoch=? WHERE instance_id=?",
          [next.coordinatorFenceToken, next.recoveryEpoch, instanceId],
        );
        return success(next);
      });
    },
    [Symbol.dispose]: file.close,
  };
}

/** Move the fence to a new recovery epoch without a database restore. */
export async function advanceSqliteRecoveryEpoch(
  path: string,
  expected: RecoveryFence,
): Promise<RecoveryResult<RecoveryFence>> {
  if (!validFence(expected)) return failure("invalid-input");
  const file = openLogFile(path);
  try {
    const next: RecoveryFence = {
      instanceId: expected.instanceId,
      coordinatorFenceToken: expected.coordinatorFenceToken + 1,
      recoveryEpoch: expected.recoveryEpoch + 1,
    };
    return file.commit(expected, () => {
      const active = readFence(file.db, expected.instanceId);
      if (!active.ok) return active;
      const { changes } = file.db.run(
        "UPDATE coordinator SET coordinator_fence_token=?,recovery_epoch=? WHERE instance_id=?",
        [next.coordinatorFenceToken, next.recoveryEpoch, expected.instanceId],
      );
      return changes === 1 ? success(next) : failure("unknown-head");
    });
  } finally {
    file.close();
  }
}

/** Rebuild a lost log from its synchronous copy, under a new recovery epoch.
 * The copy is then brought to the same fence and entries. */
export async function rebuildSqliteRecoveryLog(
  logPath: string,
  copyPath: string,
  instanceId: string,
): Promise<RecoveryResult<RecoveryFence>> {
  createSqliteRecoveryCopy(copyPath, logPath);
  let current: RecoveryResult<RecoveryFence>;
  {
    const coordinator = openSqliteRecoveryCoordinator(logPath);
    try {
      current = await coordinator.readCoordinator(instanceId);
    } finally {
      coordinator[Symbol.dispose]();
    }
  }
  if (!current.ok) return current;
  const next = await advanceSqliteRecoveryEpoch(logPath, current.value);
  if (!next.ok) return next;
  syncSqliteRecoveryCopy(logPath, copyPath);
  return next;
}
