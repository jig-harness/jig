import type { Database } from "bun:sqlite";
import { cli, isJsonObject } from "@jig/protocol/bindings/cli";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerFailure,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import {
  type AcceptedWorkRequest,
  canonicalWorkArguments,
  type RequestKey,
  type RequestReceipt,
  type RequestStatus,
  type ScopedWork,
  type ViewerWorkStore,
  type WorkRequest,
  type WorkRequestTransaction,
} from "../../core/viewer/work-requests.ts";
import { digestBytes, validDigest } from "../../recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryEntry,
  type RecoveryFailureCode,
  type RecoveryFence,
  type RecoveryLogPort,
} from "../../recovery-log/port.ts";

const FORMAT = "viewer.control-request.v1";
const WORK = "work";
const STATES = new Set([
  "recorded",
  "applied",
  "superseded",
  "rejected",
  "expired",
]);
const OPERATIONS = new Set([
  "work.retry",
  "work.hold",
  "work.release",
  "work.stop",
]);
const encode = new TextEncoder();
const databaseCodes = new Set([
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_CORRUPT",
  "SQLITE_IOERR",
  "SQLITE_READONLY",
  "SQLITE_CONSTRAINT",
  "SQLITE_FULL",
  "SQLITE_ERROR",
]);
type WorkDiagnosticPhase =
  | "append"
  | "transaction"
  | "rollback"
  | "read"
  | "recovery";
type WorkDiagnostic = { phase: WorkDiagnosticPhase; code: string };

export interface SqliteViewerWorkOptions {
  /** The Hub's authority database, after fenced recovery and migration. */
  database: Database;
  recovery: RecoveryLogPort;
  fence: () => RecoveryFence | undefined;
  nowMs: () => number;
  /** Shared directory-then-work writer coordinator, also used by other Hub decisions. */
  withWriters<T>(
    signal: AbortSignal,
    task: () => Promise<ViewerResult<T>>,
  ): Promise<ViewerResult<T>>;
  /** Recheck the live proof and effective grant inside the writer transaction. */
  verifyAccess(access: ViewerAccess): ViewerResult<undefined>;
  readWork(workId: string): ViewerResult<ScopedWork>;
  /** Update controls, eligibility and offers in this SQLite transaction without outbound effects. */
  applyControl(decision: AcceptedWorkRequest): void;
  /** Pause the shared coordinator and signing boundary on any uncertain outcome. */
  pause(): void;
  onDiagnostic?(event: WorkDiagnostic): void;
}

function reportDiagnostic(
  report: SqliteViewerWorkOptions["onDiagnostic"],
  event: WorkDiagnostic,
): void {
  try {
    report?.(event);
  } catch {
    // Diagnostics are outside the admission decision.
  }
}

function databaseCode(error: unknown): string {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && databaseCodes.has(code)
    ? code
    : "unexpected-exception";
}

function pauseFailure() {
  return refuse(
    "recovery-paused",
    "The Hub must reconcile its work request log before serving requests.",
  );
}

function workHead(database: Database): RecoveryCheckpoint | undefined {
  const row = database
    .query<{ seq: number; digest: string | null }, [string]>(
      "SELECT applied_seq AS seq, entry_digest AS digest FROM partition_head WHERE p = ?",
    )
    .get(WORK);
  if (row === null) return undefined;
  if (
    row.seq === 0 &&
    (row.digest === null || row.digest === EMPTY_RECOVERY_CHECKPOINT.digest)
  )
    return EMPTY_RECOVERY_CHECKPOINT;
  return Number.isSafeInteger(row.seq) &&
    row.seq > 0 &&
    row.digest !== null &&
    validDigest(row.digest)
    ? { seq: row.seq, digest: row.digest }
    : undefined;
}

function replay(database: Database, key: RequestKey) {
  const row = database
    .query<
      { payload_digest: string; outcome: string },
      [string, string, string]
    >(
      "SELECT payload_digest, outcome FROM replay WHERE caller = ? AND operation = ? AND retry_key = ?",
    )
    .get(key.principalId, key.operation, key.key);
  if (row === null) return succeed(undefined);
  const outcome: unknown = JSON.parse(row.outcome);
  if (
    !isJsonObject(outcome) ||
    !isRecordedReceipt(outcome.receipt) ||
    typeof outcome.repoId !== "string" ||
    !validDigest(row.payload_digest)
  )
    return pauseFailure();
  return succeed({
    receipt: outcome.receipt,
    repoId: outcome.repoId,
    payloadDigest: row.payload_digest,
  });
}

function isRecordedReceipt(value: unknown): value is RequestReceipt {
  return (
    isJsonObject(value) &&
    typeof value.requestId === "string" &&
    value.state === "recorded" &&
    value.requestRevision === 1 &&
    typeof value.recordedAtMs === "number" &&
    Number.isSafeInteger(value.recordedAtMs) &&
    value.recordedAtMs >= 0
  );
}

function applyDecision(
  database: Database,
  decision: AcceptedWorkRequest,
  head: RecoveryCheckpoint,
  applyControl: SqliteViewerWorkOptions["applyControl"],
): void {
  const { receipt, key, repoId, request, attempt } = decision;
  database.run(
    "INSERT INTO replay (caller, operation, retry_key, p, payload_digest, op_id, outcome, received_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      key.principalId,
      key.operation,
      key.key,
      WORK,
      decision.payloadDigest,
      receipt.requestId,
      JSON.stringify({ receipt, repoId }),
      receipt.recordedAtMs,
    ],
  );
  database.run(
    "INSERT INTO control_request (p, request_id, target, action, actor, revision, arguments, disposition) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      WORK,
      receipt.requestId,
      request.payload.workId,
      request.kind,
      key.principalId,
      receipt.requestRevision,
      JSON.stringify({
        repoId,
        args: request.payload,
        attempt,
        updatedAtMs: receipt.recordedAtMs,
      }),
      null,
    ],
  );
  applyControl(decision);
  database.run(
    "UPDATE partition_head SET applied_seq = ?, op_id = ?, entry_digest = ? WHERE p = ?",
    [head.seq, receipt.requestId, head.digest, WORK],
  );
}

function find(
  database: Database,
  requestId: string,
): ViewerResult<RequestStatus & { repoId: string }> {
  const row = database
    .query<
      {
        target: string;
        action: WorkRequest["kind"];
        revision: number;
        disposition: RequestStatus["state"] | null;
        arguments: string;
        received_ms: number;
      },
      [string, string]
    >(
      "SELECT c.target, c.action, c.revision, c.disposition, c.arguments, r.received_ms FROM control_request c JOIN replay r ON r.op_id = c.request_id WHERE c.p = ? AND c.request_id = ?",
    )
    .get(WORK, requestId);
  if (row === null)
    return refuse("not-found", "No such request is visible to the viewer.");
  const status: unknown = JSON.parse(row.arguments);
  const state = row.disposition ?? "recorded";
  if (
    !OPERATIONS.has(row.action) ||
    !STATES.has(state) ||
    !isJsonObject(status) ||
    typeof status.repoId !== "string" ||
    typeof status.updatedAtMs !== "number" ||
    !Number.isSafeInteger(status.updatedAtMs)
  )
    return pauseFailure();
  return succeed({
    repoId: status.repoId,
    requestId,
    requestRevision: row.revision,
    verb: row.action,
    targetId: row.target,
    state,
    recordedAtMs: row.received_ms,
    updatedAtMs: status.updatedAtMs,
  });
}

function workFence(
  options: SqliteViewerWorkOptions,
  instanceId: string,
): RecoveryFence | undefined {
  const fence = options.fence();
  const root = options.database
    .query<{ instance_id: string }, []>(
      "SELECT instance_id FROM instance_root WHERE singleton = 1",
    )
    .get();
  if (fence?.instanceId !== instanceId || root?.instance_id !== instanceId)
    return undefined;
  return fence;
}

function rollback(
  database: Database,
  report: SqliteViewerWorkOptions["onDiagnostic"],
): boolean {
  try {
    database.exec("ROLLBACK");
    return true;
  } catch (error) {
    reportDiagnostic(report, { phase: "rollback", code: databaseCode(error) });
    return false;
  }
}

function confirmationProblem(
  result: Awaited<ReturnType<RecoveryLogPort["append"]>>,
  prior: RecoveryCheckpoint,
): RecoveryFailureCode | undefined {
  if (!result.ok) return result.code;
  if (result.value.seq !== prior.seq + 1 || !validDigest(result.value.digest))
    return "checkpoint-mismatch";
  return undefined;
}

/** Recovered storage replays its own decision format. An entry from this
 * store would leave its partition head beyond what that recovery accepts. */
function ownedByRecoveredStorage(database: Database): boolean {
  const installed = database
    .query(
      "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='recovery_position'",
    )
    .get();
  return (
    installed !== null &&
    database.query("SELECT 1 FROM recovery_position").get() !== null
  );
}

function writeAccess(
  options: SqliteViewerWorkOptions,
  access: ViewerAccess,
): ViewerResult<undefined> {
  if (access.grantExpiresAtMs <= options.nowMs())
    return refuse(
      "grant-stale",
      "The work request no longer has a current grant.",
    );
  return options.verifyAccess(access);
}

/**
 * Persist receipts in the existing work partition. Lock order and coordinator
 * fencing are shared with the rest of the Hub through the supplied writer.
 */
export function createSqliteViewerWorkStore(
  options: SqliteViewerWorkOptions,
): ViewerWorkStore {
  const { database, recovery, withWriters, readWork, applyControl, nowMs } =
    options;
  let halted = false;
  let sharedPaused = false;
  const pause = () => {
    halted = true;
    if (!sharedPaused) {
      try {
        options.pause();
        sharedPaused = true;
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, {
          phase: "transaction",
          code: databaseCode(error),
        });
      }
    }
    return pauseFailure();
  };
  const transactionFailure = (
    error: unknown,
    attempted: boolean,
  ): ViewerFailure => {
    const code = databaseCode(error);
    reportDiagnostic(options.onDiagnostic, { phase: "transaction", code });
    if (attempted) return pause();
    return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED"
      ? refuse("hub-busy", "The Hub work database is locked.")
      : refuse(
          "internal-defect",
          "The Hub could not complete its work transaction.",
        );
  };
  return {
    async write(access, signal, decide) {
      return withWriters(signal, async () => {
        if (halted) return pause();
        if (signal.aborted)
          return refuse(
            "deadline-passed",
            "The request expired before the work lock was taken.",
          );
        let attempted = false;
        let began = false;
        let failure: ViewerFailure;
        try {
          const fence = workFence(options, access.instanceId);
          if (fence === undefined) return pause();
          database.exec("BEGIN IMMEDIATE");
          began = true;
          if (ownedByRecoveredStorage(database))
            return rollback(database, options.onDiagnostic)
              ? pauseFailure()
              : pause();
          const transaction: WorkRequestTransaction = {
            work: readWork,
            replay: (key) => replay(database, key),
            async record(decision) {
              if (attempted) return pause();
              if (signal.aborted || access.grantExpiresAtMs <= nowMs())
                return refuse(
                  "deadline-passed",
                  "The work request expired before its recovery append.",
                );
              const prior = workHead(database);
              if (prior === undefined) return pause();
              attempted = true;
              const confirmed = await recovery.append({
                ...fence,
                partition: WORK,
                version: 1,
                expectedPrevSeq: prior.seq,
                expectedPrevDigest: prior.digest,
                opId: decision.receipt.requestId,
                retryKey: decision.key.key,
                payloadDigest: decision.payloadDigest,
                payload: encode.encode(
                  canonicalWorkArguments(decision.request.payload),
                ),
                decidedTransition: JSON.stringify({ format: FORMAT, decision }),
              });
              const issue = confirmationProblem(confirmed, prior);
              if (!confirmed.ok || issue !== undefined) {
                reportDiagnostic(options.onDiagnostic, {
                  phase: "append",
                  code: issue ?? "unexpected-confirmation",
                });
                return pause();
              }
              applyDecision(database, decision, confirmed.value, applyControl);
              return succeed(undefined);
            },
          };
          const current = writeAccess(options, access);
          const result = current.ok ? await decide(transaction) : current;
          if (result.ok && !halted) {
            database.exec("COMMIT");
            return result;
          }
          failure =
            result.ok || attempted || result.code === "recovery-paused"
              ? pause()
              : result;
        } catch (error) {
          failure = transactionFailure(error, attempted);
        }
        return began && !rollback(database, options.onDiagnostic)
          ? pause()
          : failure;
      });
    },
    findRequest(requestId, signal) {
      // A read-only lookup reports a paused store without latching an
      // uncertain write or pausing the shared boundary.
      if (halted) return pause();
      if (options.fence() === undefined) return pauseFailure();
      if (signal.aborted)
        return refuse("deadline-passed", "The receipt lookup expired.");
      try {
        const found = find(database, requestId);
        return !found.ok && found.code === "recovery-paused"
          ? pauseFailure()
          : found;
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, {
          phase: "read",
          code: databaseCode(error),
        });
        return pauseFailure();
      }
    },
  };
}

function validRecoveryDecision(
  value: unknown,
  entry: RecoveryEntry,
): value is AcceptedWorkRequest {
  if (
    !isJsonObject(value) ||
    !isJsonObject(value.key) ||
    !isRecordedReceipt(value.receipt) ||
    !isOperatorFrame(value.request) ||
    !validRecoveryAttempt(value.attempt)
  )
    return false;
  const { key, receipt, request } = value;
  return (
    key.instanceId === entry.instanceId &&
    typeof key.principalId === "string" &&
    key.operation === request.kind &&
    key.key === request.payload.idempotencyKey &&
    key.key === entry.retryKey &&
    value.payloadDigest === entry.payloadDigest &&
    typeof value.repoId === "string" &&
    receipt.requestId === entry.opId &&
    digestBytes(encode.encode(canonicalWorkArguments(request.payload))) ===
      entry.payloadDigest
  );
}

function isOperatorFrame(value: unknown): value is WorkRequest {
  return (
    isJsonObject(value) &&
    typeof value.kind === "string" &&
    OPERATIONS.has(value.kind) &&
    cli.routes[value.kind]?.request?.check(value) === true
  );
}

function validRecoveryAttempt(value: unknown): boolean {
  return (
    value === null || (typeof value === "number" && Number.isSafeInteger(value))
  );
}

/** Apply an entry from the coordinator's verified recovery tail inside a SQLite transaction. */
export function applyRecoveredViewerRequest(
  database: Database,
  entry: RecoveryEntry,
  applyControl: SqliteViewerWorkOptions["applyControl"],
  onDiagnostic?: SqliteViewerWorkOptions["onDiagnostic"],
): ViewerResult<boolean> {
  try {
    const transition: unknown = JSON.parse(entry.decidedTransition);
    if (!isJsonObject(transition) || transition.format !== FORMAT)
      return succeed(false);
    if (
      entry.version !== 1 ||
      entry.partition !== WORK ||
      !validRecoveryDecision(transition.decision, entry)
    )
      return pauseFailure();
    return database
      .transaction(() => {
        const current = workHead(database);
        if (
          current === undefined ||
          current.seq !== entry.expectedPrevSeq ||
          current.digest !== entry.expectedPrevDigest ||
          entry.seq !== current.seq + 1
        )
          return pauseFailure();
        applyDecision(
          database,
          transition.decision as AcceptedWorkRequest,
          entry,
          applyControl,
        );
        return succeed(true);
      })
      .immediate();
  } catch (error) {
    reportDiagnostic(onDiagnostic, {
      phase: "recovery",
      code: databaseCode(error),
    });
    return pauseFailure();
  }
}
