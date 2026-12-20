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
  | { readonly ok: false; readonly code: RecoveryFailureCode };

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
}

/** The database file that a start last opened, and the fence it committed. */
export interface RecoveryDatabase {
  readonly file: string;
  readonly coordinatorFenceToken: number;
}

/** Where the local database came from, kept outside it and its backups. */
export interface RecoveryOriginPort {
  readDatabase(
    instanceId: string,
  ): Promise<RecoveryResult<RecoveryDatabase | undefined>>;
  recordDatabase(
    expected: RecoveryFence,
    file: string,
  ): Promise<RecoveryResult<void>>;
}

/** Coordinator changes require credentials separate from the hub writer. */
export interface RecoveryCoordinatorPort {
  readCoordinator(instanceId: string): Promise<RecoveryResult<RecoveryFence>>;
  advanceFence(
    expected: RecoveryFence,
    reason: "reconcile" | "restore",
  ): Promise<RecoveryResult<RecoveryFence>>;
}
