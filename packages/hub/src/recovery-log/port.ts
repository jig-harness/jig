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
}

export type RecoveryEntry = Omit<
  AppendRecoveryEntry,
  "recoveryEpoch" | "evidence"
> &
  RecoveryCheckpoint;

export interface ReadRecoveryTail extends RecoveryPartition {
  readonly localHead: RecoveryCheckpoint;
  /** Request verified operation metadata for a non-genesis local checkpoint. */
  readonly includeLocalEntry?: boolean;
  /** A checkpoint whose chain an earlier tail read of this start verified for
   * this partition. When it equals localHead, the adapter verifies only from
   * it onward instead of reading the retained chain below it again. */
  readonly verifiedThrough?: RecoveryCheckpoint;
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

export interface RecoveryEvidence extends RecoveryEvidenceKey {
  readonly digest: string;
  readonly bytes: Uint8Array;
}

export interface RecoveryPurgeMarker {
  readonly objectId: string;
  readonly throughRevision: number;
}

/** Serving and erasure in the same independent failure domain as the log. */
export interface HostedRecoveryLog extends RecoveryLogPort {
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
  /** Runs a synchronous boundary while the anchor prevents a fence advance. */
  withCurrentFence<T>(
    expected: RecoveryFence,
    emit: () => T,
  ): Promise<RecoveryResult<T>>;
  readEvidence(
    expected: RecoveryFence,
    key: RecoveryEvidenceKey,
  ): Promise<RecoveryResult<RecoveryEvidence | undefined>>;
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
