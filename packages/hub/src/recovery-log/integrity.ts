import { createHash } from "node:crypto";
import { isAsyncFunction } from "node:util/types";
import {
  parseEvidenceManifest,
  validateAppendEvidence,
} from "./evidence-list.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
  type ReadRecoveryTail,
  type RecoveryCheckpoint,
  type RecoveryEntry,
  type RecoveryEvidence,
  type RecoveryEvidenceKey,
  type RecoveryFailureCode,
  type FenceAdvance,
  type RecoveryFence,
  type RecoveryPurgeMarker,
  type RecoveryResult,
  type RecoveryTail,
} from "./port.ts";

export function failure(
  code: RecoveryFailureCode,
  seq?: number,
): { ok: false; code: RecoveryFailureCode; seq?: number } {
  return { ok: false, code, ...(seq === undefined ? {} : { seq }) };
}

export function success<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

/** A fence protects the creation of a frame, including any signing it does. */
export function synchronousValue<T>(create: () => T): RecoveryResult<T> {
  if (isAsyncFunction(create)) return failure("invalid-input");
  const value = create();
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  ) {
    void Promise.resolve(value).catch(() => undefined);
    return failure("invalid-input");
  }
  return success(value);
}

export function digestBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function validDigest(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length === 71 &&
    /^sha256:[a-f0-9]{64}$/.test(value)
  );
}

export function validText(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.isWellFormed() &&
    !value.includes("\0")
  );
}

const addedKinds = ["host", "repo", "tracker"] as const;

/** The kind of a partition that a running Hub may add. `directory` and `work`
 * exist from provisioning, and any other key is not a partition. */
export function addedPartitionKind(
  partition: string,
): (typeof addedKinds)[number] | undefined {
  if (!validText(partition)) return undefined;
  return addedKinds.find(
    (kind) =>
      partition.startsWith(`${kind}:`) && partition.length > kind.length + 1,
  );
}

function validCounter(value: number, minimum = 0): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

export function validEvidenceKey(key: RecoveryEvidenceKey): boolean {
  return validText(key.objectId) && validCounter(key.revision, 1);
}

export function validPurgeMarker(marker: RecoveryPurgeMarker): boolean {
  return validText(marker.objectId) && validCounter(marker.throughRevision, 1);
}

export function validFence(fence: RecoveryFence): boolean {
  return (
    validText(fence.instanceId) &&
    validCounter(fence.coordinatorFenceToken, 1) &&
    validCounter(fence.recoveryEpoch)
  );
}

export function validAdvance(
  expected: RecoveryFence,
  advance: FenceAdvance,
): boolean {
  const { coordinatorFenceToken, recoveryEpoch } = expected;
  return (
    validFence(expected) &&
    coordinatorFenceToken < Number.MAX_SAFE_INTEGER &&
    (advance === "reconcile" ||
      (recoveryEpoch < Number.MAX_SAFE_INTEGER &&
        validCounter(advance.authorityGeneration, 2)))
  );
}

export function matchesFence(
  active: RecoveryFence,
  expected: RecoveryFence,
): boolean {
  return (
    active.instanceId === expected.instanceId &&
    active.coordinatorFenceToken === expected.coordinatorFenceToken &&
    active.recoveryEpoch === expected.recoveryEpoch
  );
}

export function validateAppend(
  request: AppendRecoveryEntry,
): RecoveryFailureCode | undefined {
  if (request.version !== 1) return "unsupported-version";
  if (
    !validFence(request) ||
    !validText(request.partition) ||
    !validCounter(request.expectedPrevSeq) ||
    request.expectedPrevSeq === Number.MAX_SAFE_INTEGER ||
    !validDigest(request.expectedPrevDigest) ||
    !validText(request.opId) ||
    (request.retryKey !== null && !validText(request.retryKey)) ||
    !validText(request.decidedTransition) ||
    !(request.payload instanceof Uint8Array)
  ) {
    return "invalid-input";
  }
  if (digestBytes(request.payload) !== request.payloadDigest)
    return "payload-digest-mismatch";
  return validateAppendEvidence(request);
}

export function validateEvidence(
  evidence: RecoveryEvidence,
): RecoveryFailureCode | undefined {
  if (!validEvidenceKey(evidence) || !(evidence.bytes instanceof Uint8Array))
    return "invalid-input";
  if (digestBytes(evidence.bytes) !== evidence.digest)
    return "payload-digest-mismatch";
  return undefined;
}

export function validTail(request: ReadRecoveryTail): boolean {
  return (
    validFence(request) &&
    validText(request.partition) &&
    validCounter(request.localHead.seq) &&
    validDigest(request.localHead.digest) &&
    (request.includeLocalEntry === undefined ||
      typeof request.includeLocalEntry === "boolean")
  );
}

/** PostgreSQL computes the same digest from length-prefixed UTF-8 fields. */
export function entryDigest(
  entry: Omit<RecoveryEntry, "digest" | "payload">,
): string {
  const fields = [
    "jig-recovery-entry-v1",
    entry.instanceId,
    entry.partition,
    String(entry.coordinatorFenceToken),
    String(entry.seq),
    String(entry.expectedPrevSeq),
    entry.expectedPrevDigest,
    String(entry.version),
    entry.opId,
    entry.retryKey === null ? "n" : `s${entry.retryKey}`,
    entry.payloadDigest,
    entry.decidedTransition,
  ];
  const hash = createHash("sha256");
  for (const field of fields)
    hash.update(`${Buffer.byteLength(field)}:`).update(field);
  return `sha256:${hash.digest("hex")}`;
}

type StoredCounter = number | bigint | string;

function storedCounter(value: StoredCounter): number {
  if (typeof value === "number" || typeof value === "bigint")
    return Number(value);
  return typeof value === "string" &&
    /^(?:0|[1-9]\d*)$/.test(value) &&
    value.trim() === value
    ? Number(value)
    : Number.NaN;
}

export interface CoordinatorRow {
  instance_id: string;
  coordinator_fence_token: StoredCounter;
  recovery_epoch: StoredCounter;
}

export function decodeFence(
  row: CoordinatorRow | undefined,
): RecoveryFence | undefined {
  if (!row) return undefined;
  const fence = {
    instanceId: row.instance_id,
    coordinatorFenceToken: storedCounter(row.coordinator_fence_token),
    recoveryEpoch: storedCounter(row.recovery_epoch),
  };
  return validFence(fence) ? fence : undefined;
}

export interface HeadRow {
  seq: StoredCounter;
  digest: string;
}

export function decodeHead(
  row: HeadRow | undefined,
): RecoveryCheckpoint | undefined {
  if (!row) return undefined;
  const seq = storedCounter(row.seq);
  return validCounter(seq) && validDigest(row.digest)
    ? { seq, digest: row.digest }
    : undefined;
}

export interface EntryRow {
  seq: StoredCounter;
  coordinator_fence_token: StoredCounter;
  prev_seq: StoredCounter;
  prev_digest: string;
  entry_digest: string;
  version: number;
  op_id: string;
  retry_key: string | null;
  payload_digest: string;
  decided_transition: string;
  bytes: Uint8Array | null;
  /** This pass has already read the payload and found it to have its digest,
   * so the row comes without the bytes. */
  checked?: boolean;
}

/** An entry whose payload is left out when this pass checked it before. */
export type VerifiedEntry = Omit<RecoveryEntry, "payload"> &
  Partial<Pick<RecoveryEntry, "payload">>;

function payloadFault(row: EntryRow, seq: number) {
  if (row.checked) return undefined;
  if (!(row.bytes instanceof Uint8Array))
    return failure("payload-missing", seq);
  return digestBytes(row.bytes) === row.payload_digest
    ? undefined
    : failure("payload-digest-mismatch", seq);
}

export function verifyEntry(
  request: ReadRecoveryTail,
  previous: RecoveryCheckpoint,
  head: RecoveryCheckpoint,
  row: EntryRow,
): RecoveryResult<VerifiedEntry> {
  const seq = storedCounter(row.seq);
  const expectedPrevSeq = storedCounter(row.prev_seq);
  const due = previous.seq + 1;
  if (seq !== due || seq > head.seq || expectedPrevSeq !== previous.seq) {
    return failure("history-gap", due);
  }
  if (row.version !== 1) return failure("unsupported-version", seq);
  const fault = payloadFault(row, seq);
  if (fault) return fault;
  const entry: VerifiedEntry = {
    instanceId: request.instanceId,
    partition: request.partition,
    coordinatorFenceToken: storedCounter(row.coordinator_fence_token),
    seq,
    expectedPrevSeq,
    expectedPrevDigest: row.prev_digest,
    digest: row.entry_digest,
    version: row.version,
    opId: row.op_id,
    retryKey: row.retry_key,
    payloadDigest: row.payload_digest,
    ...(row.bytes ? { payload: row.bytes } : {}),
    decidedTransition: row.decided_transition,
  };
  if (!matchesEntry(request, previous, entry)) {
    return failure("entry-digest-mismatch", seq);
  }
  if (parseEvidenceManifest(entry.decidedTransition).kind === "invalid") {
    return failure("invalid-anchor-evidence", seq);
  }
  return success(entry);
}

function matchesEntry(
  request: ReadRecoveryTail,
  previous: RecoveryCheckpoint,
  entry: VerifiedEntry,
): boolean {
  return (
    validCounter(entry.coordinatorFenceToken, 1) &&
    entry.coordinatorFenceToken <= request.coordinatorFenceToken &&
    entry.expectedPrevDigest === previous.digest &&
    entryDigest(entry) === entry.digest
  );
}

/** With `fromCheckpoint`, the rows start at the caller's checkpoint entry
 * instead of the first entry, and the caller has verified the chain up to that
 * entry in the same snapshot. The entry's own digest must be the checkpoint's
 * (checked at the end), and every later entry must chain from it to the head. */
export function tailVerifier(
  request: ReadRecoveryTail,
  head: RecoveryCheckpoint,
  fromCheckpoint = false,
) {
  let previous = EMPTY_RECOVERY_CHECKPOINT;
  let first = fromCheckpoint && request.localHead.seq > 0;
  let localDigest = previous.digest;
  let localEntry: RecoveryTail["localEntry"];
  const entries: RecoveryEntry[] = [];
  return {
    add(row: EntryRow) {
      if (first) {
        first = false;
        if (storedCounter(row.seq) !== request.localHead.seq)
          return failure("checkpoint-mismatch", request.localHead.seq);
        previous = {
          seq: storedCounter(row.prev_seq),
          digest: row.prev_digest,
        };
      }
      const checked = verifyEntry(request, previous, head, row);
      if (!checked.ok) return checked;
      const entry = checked.value;
      if (entry.seq === request.localHead.seq) {
        localDigest = entry.digest;
        if (request.includeLocalEntry)
          localEntry = {
            opId: entry.opId,
            decidedTransition: entry.decidedTransition,
          };
      }
      if (entry.seq > request.localHead.seq) {
        // The caller applies it, so it needs the payload itself.
        const { payload } = entry;
        if (!payload) return failure("payload-missing", entry.seq);
        entries.push({ ...entry, payload });
      }
      previous = { seq: entry.seq, digest: entry.digest };
      return checked;
    },
    finish(): RecoveryResult<RecoveryTail> {
      if (previous.seq !== head.seq)
        return failure("history-gap", previous.seq + 1);
      if (previous.digest !== head.digest)
        return failure("entry-digest-mismatch", head.seq);
      if (request.localHead.digest !== localDigest)
        return failure("checkpoint-mismatch", request.localHead.seq);
      return success({ head, entries, ...(localEntry ? { localEntry } : {}) });
    },
  };
}
