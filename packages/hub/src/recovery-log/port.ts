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
}

export type RecoveryEntry = Omit<AppendRecoveryEntry, "recoveryEpoch"> &
  RecoveryCheckpoint;

export interface ReadRecoveryTail extends RecoveryPartition {
  readonly localHead: RecoveryCheckpoint;
}

export interface RecoveryTail {
  readonly head: RecoveryCheckpoint;
  readonly entries: readonly RecoveryEntry[];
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
  | "entry-digest-mismatch"
  | "payload-missing"
  | "payload-digest-mismatch"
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

/** Coordinator changes require credentials separate from the hub writer. */
export interface RecoveryCoordinatorPort {
  readCoordinator(instanceId: string): Promise<RecoveryResult<RecoveryFence>>;
  advanceFence(
    expected: RecoveryFence,
    reason: "reconcile" | "restore",
  ): Promise<RecoveryResult<RecoveryFence>>;
}
