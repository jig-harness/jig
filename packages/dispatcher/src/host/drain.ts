// Scope: dispatcher graceful drain, overlap cutoff, lease-boundary cutoff, and
// outbox settlement before dispatcher replacement during a rolling upgrade.
// Never assumes a timeout stopped a publisher; holds uncertain writes for
// reconciliation by original operation identity and source evidence.

export interface RunningAttemptHandle {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly harnessExecutable: string;
  readonly manifestDigest: string;
  readonly cancel: (reason: string) => Promise<void> | void;
}

export interface DurableOutboxPort {
  /** Number of pending unpublished proposals or unacknowledged effect records. */
  readonly pendingCount: () => number;
  /** Number of uncertain/in-flight effects awaiting source reconciliation. */
  readonly uncertainCount: () => number;
  /** Attempts to settle/reconcile pending durable outbox entries. */
  readonly reconcile: () => Promise<void>;
}

export interface DrainStatus {
  readonly draining: boolean;
  readonly reason?: string;
  readonly overlapEndsAtMs?: number;
  readonly activeWorkers: number;
  readonly pendingOutbox: number;
  readonly uncertainEffects: number;
  readonly drained: boolean;
}

export class DispatcherDrainController {
  #draining = false;
  #reason: string | undefined;
  #overlapEndsAtMs: number | undefined;
  readonly #attempts = new Map<string, RunningAttemptHandle>();
  readonly #outbox: DurableOutboxPort;

  constructor(outbox: DurableOutboxPort) {
    this.#outbox = outbox;
  }

  /** Stops claiming new work immediately while allowing running attempts to
   * complete on their original binaries until drained or overlap ends. */
  beginDrain(reason: string, overlapEndsAtMs?: number): void {
    this.#draining = true;
    this.#reason = reason;
    if (overlapEndsAtMs !== undefined) {
      this.#overlapEndsAtMs = overlapEndsAtMs;
    }
  }

  /** Updates the rolling transition's overlap deadline so no job that cannot
   * finish in the remaining overlap is started. */
  setOverlapDeadline(overlapEndsAtMs: number | undefined): void {
    this.#overlapEndsAtMs = overlapEndsAtMs;
  }

  /** Whether this dispatcher may claim a new job of `estimatedDurationMs`. */
  canClaimNewWork(
    estimatedDurationMs: number,
    nowMs: number,
  ): { readonly allowed: boolean; readonly reason?: string } {
    if (this.#draining) {
      return {
        allowed: false,
        reason: `Dispatcher is draining (${this.#reason ?? "planned switch"}).`,
      };
    }
    if (
      this.#overlapEndsAtMs !== undefined &&
      nowMs + estimatedDurationMs > this.#overlapEndsAtMs
    ) {
      return {
        allowed: false,
        reason:
          "Remaining transition overlap is shorter than the job's execution window.",
      };
    }
    return { allowed: true };
  }

  registerAttempt(handle: RunningAttemptHandle): void {
    this.#attempts.set(handle.leaseId, handle);
  }

  completeAttempt(leaseId: string): void {
    this.#attempts.delete(leaseId);
  }

  /** Stops protected work immediately at the lease boundary when lease renewal
   * fails (revocation, fence, overlap expiry, or Hub quarantine). */
  async stopAtLeaseBoundary(leaseId: string, reason: string): Promise<boolean> {
    const handle = this.#attempts.get(leaseId);
    if (!handle) return false;
    await handle.cancel(reason);
    return true;
  }

  /** Enforces overlap expiry: prevents new starts, cancels remaining old
   * attempts at local handoff, and reconciles possibly sent effects without
   * restoring write access. */
  async enforceOverlapExpiry(nowMs: number): Promise<void> {
    if (this.#overlapEndsAtMs === undefined || nowMs < this.#overlapEndsAtMs) {
      return;
    }
    this.#draining = true;
    this.#reason = "overlap-expired";
    for (const handle of this.#attempts.values()) {
      await handle.cancel("overlap-expired");
    }
    await this.#outbox.reconcile();
  }

  /** Reports whether workers, publisher, and durable outbox are completely drained.
   * Unsettled or uncertain effects block completion until reconciled (never
   * assuming a timeout stopped an old publisher!). */
  status(): DrainStatus {
    const activeWorkers = this.#attempts.size;
    const pendingOutbox = this.#outbox.pendingCount();
    const uncertainEffects = this.#outbox.uncertainCount();
    return {
      draining: this.#draining,
      ...(this.#reason ? { reason: this.#reason } : {}),
      ...(this.#overlapEndsAtMs !== undefined
        ? { overlapEndsAtMs: this.#overlapEndsAtMs }
        : {}),
      activeWorkers,
      pendingOutbox,
      uncertainEffects,
      drained:
        this.#draining &&
        activeWorkers === 0 &&
        pendingOutbox === 0 &&
        uncertainEffects === 0,
    };
  }

  /** Polls outbox reconciliation until fully drained or deadline expires. */
  async waitUntilDrained(
    nowMs: () => number,
    deadlineMs: number,
    stepMs = 25,
  ): Promise<DrainStatus> {
    while (nowMs() < deadlineMs) {
      await this.#outbox.reconcile();
      const current = this.status();
      if (current.drained) return current;
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    return this.status();
  }
}
