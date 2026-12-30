export interface RecoveryCheckpoint {
  readonly seq: number;
  readonly digest: string;
}

export const EMPTY_RECOVERY_CHECKPOINT: RecoveryCheckpoint = Object.freeze({
  seq: 0,
  digest:
    "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
});

export interface RecoveryFence {
  readonly instanceId: string;
  readonly coordinatorFenceToken: number;
  readonly recoveryEpoch: number;
}

interface RecoveryPartition extends RecoveryFence {
  readonly partition: string;
}

export interface AppendRecoveryEntry extends RecoveryPartition {
  readonly expectedPrevSeq: number;
  readonly expectedPrevDigest: string;
  readonly version: number;
  readonly opId: string;
  readonly retryKey: string | null;
  readonly payloadDigest: string;
  readonly payload: Uint8Array;
  readonly decidedTransition: string;
  /** Optional sensitive bytes are stored apart from immutable replay data. */
  readonly evidence?: RecoveryEvidence;
  /** Up to five independently erasable texts committed in the same transaction
   * as the entry. Must match the manifest in `decidedTransition` 1:1. */
  readonly evidenceList?: readonly RecoveryEvidence[];
}

export type RecoveryEntry = Omit<
  AppendRecoveryEntry,
  "recoveryEpoch" | "evidence" | "evidenceList"
> &
  RecoveryCheckpoint;

/** The payloads that one sweep over a log has read and hashed. */
export interface CheckedPayloads {
  /** Whether the payload stored at `place` had exactly this digest. */
  has(place: number | null, digest: string): boolean;
}

export interface ReadRecoveryTail extends RecoveryPartition {
  readonly localHead: RecoveryCheckpoint;
  /** What `checkPayloads` of the same log returned for this pass. A payload
   * that it covers is not read again. Any other one is read and hashed here. */
  readonly checked?: CheckedPayloads | undefined;
  /** Request verified operation metadata for a non-genesis local checkpoint. */
  readonly includeLocalEntry?: boolean;
}

export interface RecoveryTail {
  readonly head: RecoveryCheckpoint;
  readonly entries: readonly RecoveryEntry[];
  readonly localEntry?: Pick<RecoveryEntry, "opId" | "decidedTransition">;
}

export type RecoveryFailureCode =
  | "invalid-input"
  | "stale-fence"
  | "checkpoint-mismatch"
  | "unknown-head"
  | "invalid-anchor-evidence"
  | "tail-limit-exceeded"
  | "local-ahead"
  | "history-gap"
  | "restore-required"
  | "entry-digest-mismatch"
  | "payload-missing"
  | "payload-digest-mismatch"
  | "evidence-purged"
  | "unsupported-version"
  | "duplicate-operation"
  | "unavailable";

export type RecoveryResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: RecoveryFailureCode;
      /** The entry a failed tail read concerns: the missing or damaged one. */
      readonly seq?: number;
    };

export interface RecoveryLogPort {
  /** An unavailable append has an unknown outcome. Fence before inspecting its tail. */
  append(
    request: AppendRecoveryEntry,
  ): Promise<RecoveryResult<RecoveryCheckpoint>>;
  readTail(request: ReadRecoveryTail): Promise<RecoveryResult<RecoveryTail>>;
}

export interface RecoveryEvidenceKey {
  readonly objectId: string;
  readonly revision: number;
}

/** Maximum erasable evidence items one recovery-log entry may carry. */
export const MAX_ENTRY_EVIDENCE = 5;

/** Maximum total bytes of an entry's `evidenceList`, alike on both engines: the
 * smaller of their two default limits. */
export const MAX_ENTRY_EVIDENCE_BYTES = 64 * 1024 * 1024;

/** Maximum UTF-8 bytes of an `objectId` in an `evidenceList`: PostgreSQL cannot
 * index a much longer one, SQLite could. */
export const MAX_EVIDENCE_OBJECT_ID_BYTES = 1024;

export interface RecoveryEvidence extends RecoveryEvidenceKey {
  readonly digest: string;
  readonly bytes: Uint8Array;
}

/** Immutable reference to one erasable evidence item, covered by `entry_digest`. */
export type RecoveryEvidenceRef = Omit<RecoveryEvidence, "bytes">;

export interface RecoveryPurgeMarker {
  readonly objectId: string;
  readonly throughRevision: number;
}

/** Serving and erasure in the same independent failure domain as the log. */
export interface HostedRecoveryLog extends RecoveryLogPort {
  /** Whether this handle refuses every call from now on, as one to a file does
   * after a write of its own failed. */
  isStopped(): boolean;
  /** Reads and hashes every payload once, in the order in which they are
   * stored, for the `readTail` calls of one pass over all partitions. It
   * reports no damage: the entry's `readTail` finds and names it. Undefined
   * from a log that gains nothing by it, and checks each payload with its
   * entry. */
  checkPayloads(): Promise<CheckedPayloads | undefined>;
  readPartitions(
    expected: RecoveryFence,
  ): Promise<RecoveryResult<readonly string[]>>;
  /** Creates the empty head of a host, repository or tracker partition. An
   * existing head is a `duplicate-operation`. An unavailable reply has an
   * unknown outcome, as for an append. */
  addPartition(
    expected: RecoveryFence,
    partition: string,
  ): Promise<RecoveryResult<void>>;
  /** Runs a synchronous boundary while the anchor prevents a fence advance.
   * With `check`, nothing leaves the boundary, so a log whose write waits for
   * the disk may answer from the fence it reads beside that write. */
  withCurrentFence<T>(
    expected: RecoveryFence,
    emit: () => T,
    purpose?: "check",
  ): Promise<RecoveryResult<T>>;
  readEvidence(
    expected: RecoveryFence,
    key: RecoveryEvidenceKey,
  ): Promise<RecoveryResult<RecoveryEvidence | undefined>>;
  /** Unpurged evidence rows whose `objectId` begins with `prefix`, ordered by
   * `(objectId, revision)` in binary/C order. Digest verification is left to
   * the caller so one damaged row never blocks reading the others. A log need
   * not end a read that hangs: the caller limits its own wait. */
  readEvidencePrefix(
    expected: RecoveryFence,
    prefix: string,
  ): Promise<RecoveryResult<readonly RecoveryEvidence[]>>;
  /** Stores erasable evidence under the current fence without appending a log
   * entry. Refuses purged objects and conflicting bytes. */
  storeEvidence(
    expected: RecoveryFence,
    evidence: RecoveryEvidence,
  ): Promise<RecoveryResult<void>>;
  readPurgeMarkers(
    expected: RecoveryFence,
  ): Promise<RecoveryResult<readonly RecoveryPurgeMarker[]>>;
  /** Commits the marker and removes the covered evidence together. */
  purgeEvidence(
    expected: RecoveryFence,
    marker: RecoveryPurgeMarker,
  ): Promise<RecoveryResult<void>>;
  /** Records that the run of this fence starts to serve, or with how many
   * commits to its database it stopped. */
  recordRun(
    expected: RecoveryFence,
    stoppedCommits: number | null,
  ): Promise<RecoveryResult<void>>;
}

/** The last run of the Hub, kept outside its database and its backups. */
export interface RecordedRun {
  readonly coordinatorFenceToken: number;
  /** How often the run had committed to its database when it stopped. Null
   * while it serves, and after a stop it could not record. */
  readonly stoppedCommits: number | null;
}

/** Why the fence moves. A restore names the authority generation it gives the
 * Hub, which must be higher than every one recorded before. */
export type FenceAdvance =
  | "reconcile"
  | { readonly authorityGeneration: number };

/** Coordinator changes require credentials separate from the hub writer. */
export interface RecoveryCoordinatorPort {
  readCoordinator(instanceId: string): Promise<RecoveryResult<RecoveryFence>>;
  /** The run that last served, or undefined when none has. */
  readRun(instanceId: string): Promise<RecoveryResult<RecordedRun | undefined>>;
  /** The authority generation of the last restore, or undefined before one. */
  readAuthorityGeneration(
    instanceId: string,
  ): Promise<RecoveryResult<number | undefined>>;
  /** Moves the fence. A restore also increments the recovery epoch and records
   * its authority generation in the same commit. */
  advanceFence(
    expected: RecoveryFence,
    advance: FenceAdvance,
  ): Promise<RecoveryResult<RecoveryFence>>;
}
