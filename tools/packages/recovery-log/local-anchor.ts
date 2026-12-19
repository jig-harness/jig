import { Database } from "bun:sqlite";
import { closeSync, openSync, readFileSync } from "node:fs";
import {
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
  validateAppend,
  validFence,
  validTail,
  verifyTail,
} from "../../../packages/hub/src/recovery-log/integrity.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type ReadRecoveryTail,
  type RecoveryCoordinatorPort,
  type RecoveryFence,
  type RecoveryLogPort,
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

export function openLocalRecoveryAnchor(
  path: string,
): RecoveryLogPort & RecoveryCoordinatorPort {
  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
  );
  if (
    !db.query("SELECT name FROM sqlite_master WHERE name='coordinator'").get()
  ) {
    db.transaction(() => {
      db.exec(readFileSync(schema, "utf8"));
      db.exec(readFileSync(payloadSchema, "utf8"));
      db.run("INSERT INTO coordinator VALUES ('hub', 1, 0)");
      db.run("INSERT INTO anchor_head VALUES ('hub', 'work', 0, ?)", [
        EMPTY_RECOVERY_CHECKPOINT.digest,
      ]);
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

  const advanceFence = db.transaction(
    (expected: RecoveryFence, reason: "reconcile" | "restore") => {
      if (
        !validFence(expected) ||
        expected.coordinatorFenceToken === Number.MAX_SAFE_INTEGER ||
        (reason === "restore" &&
          expected.recoveryEpoch === Number.MAX_SAFE_INTEGER)
      ) {
        return failure("invalid-input");
      }
      const active = checkFence(expected);
      if (!active.ok) return active;
      const next = {
        instanceId: expected.instanceId,
        coordinatorFenceToken: expected.coordinatorFenceToken + 1,
        recoveryEpoch: expected.recoveryEpoch + Number(reason === "restore"),
      };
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
        return stored.ok ? append.immediate(request) : stored;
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
    async advanceFence(expected, reason) {
      return inStore(() => advanceFence.immediate(expected, reason));
    },
  };
}
