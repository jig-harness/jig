import { Database } from "bun:sqlite";
import { closeSync, openSync, readFileSync } from "node:fs";
import {
  addedPartitionKind,
  type CoordinatorRow,
  decodeFence,
  decodeHead,
  digestBytes,
  entryDigest,
  type EntryRow,
  failure,
  type HeadRow,
  matchesFence,
  success,
  synchronousValue,
  validAdvance,
  validateAppend,
  validEvidenceKey,
  validFence,
  validPurgeMarker,
  validTail,
  verifyTail,
} from "../../../packages/hub/src/recovery-log/integrity.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type FenceAdvance,
  type HostedRecoveryLog,
  type ReadRecoveryTail,
  type RecoveryCheckpoint,
  type RecoveryCoordinatorPort,
  type RecoveryEvidence,
  type RecordedRun,
  type RecoveryFence,
  type RecoveryPurgeMarker,
  type RecoveryResult,
} from "../../../packages/hub/src/recovery-log/port.ts";

const schema = new URL(
  "../../../design/hub-storage/anchor.sql",
  import.meta.url,
);
const payloadSchema = new URL(
  "../../../packages/hub/src/recovery-log/payload.sql",
  import.meta.url,
);

function inStore<T>(read: () => RecoveryResult<T>): RecoveryResult<T> {
  try {
    return read();
  } catch {
    return failure("unavailable");
  }
}

class RefusedAppend extends Error {
  readonly refusal: ReturnType<typeof failure>;

  constructor(refusal: ReturnType<typeof failure>) {
    super(refusal.code);
    this.refusal = refusal;
  }
}

export function openLocalRecoveryAnchor(
  path: string,
  {
    instanceId = "hub",
    partitions = ["work"],
  }: { instanceId?: string; partitions?: readonly string[] } = {},
): HostedRecoveryLog & RecoveryCoordinatorPort & Disposable {
  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path);
  db.exec(
    "PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
  );
  if (
    !db.query("SELECT name FROM sqlite_master WHERE name='coordinator'").get()
  ) {
    db.transaction(() => {
      db.exec(readFileSync(schema, "utf8"));
      db.exec(readFileSync(payloadSchema, "utf8"));
      db.run("INSERT INTO coordinator VALUES (?, 1, 0)", [instanceId]);
      for (const partition of partitions) {
        db.run("INSERT INTO anchor_head VALUES (?, ?, 0, ?)", [
          instanceId,
          partition,
          EMPTY_RECOVERY_CHECKPOINT.digest,
        ]);
      }
    }).immediate();
  }

  const coordinator = (instanceId: string) =>
    decodeFence(
      db
        .query<CoordinatorRow, [string]>(
          "SELECT * FROM coordinator WHERE instance_id = ?",
        )
        .get(instanceId) ?? undefined,
    );
  const head = (instanceId: string, partition: string) =>
    decodeHead(
      db
        .query<HeadRow, [string, string]>(
          "SELECT seq, digest FROM anchor_head WHERE instance_id = ? AND p = ?",
        )
        .get(instanceId, partition) ?? undefined,
    );
  function checkFence(expected: RecoveryFence) {
    const active = coordinator(expected.instanceId);
    if (!active) return failure("unknown-head");
    return matchesFence(active, expected)
      ? success(active)
      : failure("stale-fence");
  }
  const payload = (instanceId: string, digest: string) =>
    db
      .query<{ bytes: Uint8Array }, [string, string]>(
        "SELECT bytes FROM recovery_payload WHERE instance_id = ? AND digest = ?",
      )
      .get(instanceId, digest)?.bytes;

  const marker = (instanceId: string, objectId: string) =>
    db
      .query<{ through_rev: number }, [string, string]>(
        "SELECT through_rev FROM purge_marker WHERE instance_id = ? AND object_id = ?",
      )
      .get(instanceId, objectId)?.through_rev ?? 0;

  const storeEvidence = db.transaction((request: AppendRecoveryEntry) => {
    const active = checkFence(request);
    if (!active.ok) return active;
    const evidence = request.evidence;
    if (!evidence) return success(undefined);
    const { instanceId } = request;
    const { objectId, revision, digest, bytes } = evidence;
    if (marker(instanceId, objectId) >= revision)
      return failure("evidence-purged");
    db.run(
      "INSERT INTO recovery_evidence VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      [instanceId, objectId, revision, digest, bytes],
    );
    const stored = db
      .query<{ digest: string; bytes: Uint8Array }, [string, string, number]>(
        "SELECT digest,bytes FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
      )
      .get(instanceId, objectId, revision);
    return stored?.digest === digest && digestBytes(stored.bytes) === digest
      ? success(undefined)
      : failure("payload-digest-mismatch");
  });

  const storePayload = db.transaction((request: AppendRecoveryEntry) => {
    const active = checkFence(request);
    if (!active.ok) return active;
    db.run(
      "INSERT INTO recovery_payload VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      [request.instanceId, request.payloadDigest, request.payload],
    );
    const stored = payload(request.instanceId, request.payloadDigest);
    return stored && digestBytes(stored) === request.payloadDigest
      ? success(undefined)
      : failure("payload-digest-mismatch");
  });

  /** What is wrong with the entry the next one would follow, or its payload. */
  const priorDamage = (
    instanceId: string,
    partition: string,
    { seq, digest }: RecoveryCheckpoint,
  ) => {
    if (seq === 0) return undefined;
    const prior = db
      .query<{ payload_digest: string }, [string, string, number, string]>(
        "SELECT payload_digest FROM recovery_entry WHERE instance_id = ? AND p = ? AND seq = ? AND entry_digest = ?",
      )
      .get(instanceId, partition, seq, digest);
    if (!prior) return "history-gap";
    const bytes = payload(instanceId, prior.payload_digest);
    if (!bytes) return "payload-missing";
    return digestBytes(bytes) === prior.payload_digest
      ? undefined
      : "payload-digest-mismatch";
  };

  const append = db.transaction((request: AppendRecoveryEntry) => {
    const active = checkFence(request);
    if (!active.ok) return active;
    const { instanceId, partition, expectedPrevSeq, expectedPrevDigest, opId } =
      request;
    const latest = head(instanceId, partition);
    if (!latest) return failure("unknown-head");
    if (
      latest.seq !== expectedPrevSeq ||
      latest.digest !== expectedPrevDigest
    ) {
      return failure("checkpoint-mismatch");
    }
    const damaged = priorDamage(instanceId, partition, latest);
    if (damaged) return failure(damaged);
    const stored = payload(instanceId, request.payloadDigest);
    if (!stored) return failure("payload-missing");
    if (digestBytes(stored) !== request.payloadDigest)
      return failure("payload-digest-mismatch");
    if (
      db
        .query(
          "SELECT 1 FROM recovery_entry WHERE instance_id = ? AND p = ? AND op_id = ?",
        )
        .get(instanceId, partition, opId)
    ) {
      return failure("duplicate-operation");
    }
    const seq = expectedPrevSeq + 1;
    const digest = entryDigest({ ...request, seq });
    db.run(
      "INSERT INTO recovery_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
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
      ],
    );
    db.run(
      "UPDATE anchor_head SET seq = ?, digest = ? WHERE instance_id = ? AND p = ?",
      [seq, digest, instanceId, partition],
    );
    return success({ seq, digest });
  });

  /** Evidence commits with the entry that names it or not at all. */
  const decide = db.transaction((request: AppendRecoveryEntry) => {
    const evidence = storeEvidence(request);
    const appended = evidence.ok ? append(request) : evidence;
    if (!appended.ok) throw new RefusedAppend(appended);
    return appended;
  });

  const readTail = db.transaction((request: ReadRecoveryTail) => {
    if (!validTail(request)) return failure("invalid-input");
    const active = checkFence(request);
    if (!active.ok) return active;
    const { instanceId, partition } = request;
    const latest = head(instanceId, partition);
    if (!latest) return failure("unknown-head");
    const rows = db
      .query<EntryRow, [string, string]>(`
      SELECT entry.*, payload.bytes FROM recovery_entry AS entry
      LEFT JOIN recovery_payload AS payload
        ON payload.instance_id = entry.instance_id AND payload.digest = entry.payload_digest
      WHERE entry.instance_id = ? AND entry.p = ? ORDER BY entry.seq
    `)
      .all(instanceId, partition);
    return verifyTail(request, latest, rows);
  });

  const recordedGeneration = (instanceId: string) =>
    db
      .query<{ latest: number | null }, [string]>(
        "SELECT max(authority_generation) AS latest FROM authority_advance WHERE instance_id=?",
      )
      .get(instanceId)?.latest ?? undefined;

  const advanceFence = db.transaction(
    (expected: RecoveryFence, advance: FenceAdvance) => {
      if (!validAdvance(expected, advance)) return failure("invalid-input");
      const active = checkFence(expected);
      if (!active.ok) return active;
      const restoring = advance !== "reconcile";
      const next = {
        instanceId: expected.instanceId,
        coordinatorFenceToken: expected.coordinatorFenceToken + 1,
        recoveryEpoch: expected.recoveryEpoch + Number(restoring),
      };
      if (restoring) {
        const { authorityGeneration } = advance;
        if ((recordedGeneration(next.instanceId) ?? 0) >= authorityGeneration)
          return failure("invalid-input");
        db.run("INSERT INTO authority_advance VALUES (?, ?, ?, ?)", [
          next.instanceId,
          authorityGeneration,
          next.coordinatorFenceToken,
          next.recoveryEpoch,
        ]);
      }
      db.run(
        "UPDATE coordinator SET coordinator_fence_token = ?, recovery_epoch = ? WHERE instance_id = ?",
        [next.coordinatorFenceToken, next.recoveryEpoch, next.instanceId],
      );
      return success(next);
    },
  );

  return {
    async append(request) {
      return inStore(() => {
        const invalid = validateAppend(request);
        if (invalid) return failure(invalid);
        const stored = storePayload.immediate(request);
        if (!stored.ok) return stored;
        try {
          return decide.immediate(request);
        } catch (error) {
          if (error instanceof RefusedAppend) return error.refusal;
          throw error;
        }
      });
    },
    async readTail(request) {
      return inStore(() => readTail(request));
    },
    async readCoordinator(instanceId) {
      return inStore(() => {
        const active = coordinator(instanceId);
        return active ? success(active) : failure("unknown-head");
      });
    },
    async readAuthorityGeneration(instanceId) {
      return inStore(() => success(recordedGeneration(instanceId)));
    },
    async advanceFence(expected, advance) {
      return inStore(() => advanceFence.immediate(expected, advance));
    },
    async readRun(instanceId) {
      return inStore(() =>
        success(
          db
            .query<RecordedRun, [string]>(
              "SELECT coordinator_fence_token AS coordinatorFenceToken,stopped_commits AS stoppedCommits FROM recovery_run WHERE instance_id=?",
            )
            .get(instanceId) ?? undefined,
        ),
      );
    },
    async recordRun(expected, stoppedCommits) {
      return inStore(() =>
        db
          .transaction(() => {
            const active = checkFence(expected);
            if (!active.ok) return active;
            db.run(
              `INSERT INTO recovery_run VALUES (?, ?, ?)
          ON CONFLICT(instance_id) DO UPDATE SET coordinator_fence_token=excluded.coordinator_fence_token,stopped_commits=excluded.stopped_commits`,
              [
                expected.instanceId,
                expected.coordinatorFenceToken,
                stoppedCommits,
              ],
            );
            return success(undefined);
          })
          .immediate(),
      );
    },
    async withCurrentFence(expected, emit) {
      return inStore(() =>
        db
          .transaction(() => {
            const active = checkFence(expected);
            return active.ok ? synchronousValue(emit) : active;
          })
          .immediate(),
      );
    },
    async readPartitions(expected) {
      return inStore(() =>
        db
          .transaction(() => {
            const active = checkFence(expected);
            return active.ok
              ? success(
                  db
                    .query<{ p: string }, [string]>(
                      "SELECT p FROM anchor_head WHERE instance_id=? ORDER BY p COLLATE BINARY",
                    )
                    .all(expected.instanceId)
                    .map(({ p }) => p),
                )
              : active;
          })
          .deferred(),
      );
    },
    async addPartition(expected, partition) {
      return inStore(() =>
        db
          .transaction(() => {
            if (!validFence(expected) || !addedPartitionKind(partition))
              return failure("invalid-input");
            const active = checkFence(expected);
            if (!active.ok) return active;
            const { instanceId } = expected;
            if (head(instanceId, partition))
              return failure("duplicate-operation");
            db.run("INSERT INTO anchor_head VALUES (?, ?, 0, ?)", [
              instanceId,
              partition,
              EMPTY_RECOVERY_CHECKPOINT.digest,
            ]);
            return success(undefined);
          })
          .immediate(),
      );
    },
    async readEvidence(expected, key) {
      return inStore(() =>
        db
          .transaction(() => {
            const active = checkFence(expected);
            if (!active.ok) return active;
            if (!validEvidenceKey(key)) return failure("invalid-input");
            const { instanceId } = expected;
            if (marker(instanceId, key.objectId) >= key.revision)
              return success(undefined);
            const row = db
              .query<
                Pick<RecoveryEvidence, "digest" | "bytes">,
                [string, string, number]
              >(
                "SELECT digest,bytes FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
              )
              .get(instanceId, key.objectId, key.revision);
            if (!row) return success(undefined);
            return row.digest === digestBytes(row.bytes)
              ? success({ ...key, ...row })
              : failure("payload-digest-mismatch");
          })
          .deferred(),
      );
    },
    async readPurgeMarkers(expected) {
      return inStore(() =>
        db
          .transaction(() => {
            const active = checkFence(expected);
            return active.ok
              ? success(
                  db
                    .query<RecoveryPurgeMarker, [string]>(
                      "SELECT object_id AS objectId,through_rev AS throughRevision FROM purge_marker WHERE instance_id=?",
                    )
                    .all(expected.instanceId),
                )
              : active;
          })
          .deferred(),
      );
    },
    async purgeEvidence(expected, purge) {
      return inStore(() =>
        db
          .transaction(() => {
            const active = checkFence(expected);
            if (!active.ok) return active;
            if (!validPurgeMarker(purge)) return failure("invalid-input");
            const { instanceId } = expected;
            const { objectId, throughRevision } = purge;
            db.run(
              `INSERT INTO purge_marker VALUES (?, ?, ?, ?)
          ON CONFLICT(instance_id,object_id) DO UPDATE SET through_rev=max(through_rev,excluded.through_rev)`,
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
            return success(undefined);
          })
          .immediate(),
      );
    },
    [Symbol.dispose]: () => db.close(),
  };
}
