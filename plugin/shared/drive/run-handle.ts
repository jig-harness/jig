/**
 * A live child, handed to `RunOptions.onSpawn` the moment it exists, so a
 * caller can END it on an event of its own rather than only on a deadline.
 *
 * `drive.ts` is the caller this exists for. Its pass command is undeadlined by
 * design — a review round takes as long as it takes — but two events must still
 * terminate it: losing the single-instance lock mid-pass (the pass would go on
 * editing and pushing on behalf of a claim another driver now holds), and a
 * SIGINT/SIGTERM that reaches only the driver pid (releasing the locks while
 * the pass lives is the same concurrency by a different route).
 */
export interface RunHandle {
  /**
   * SIGTERM the child — its whole process group where the platform has one —
   * escalating to SIGKILL after a grace period, then WAIT for the group to
   * actually be gone. Idempotent; concurrent calls share one outcome.
   *
   * Resolves `true` only when the tree's termination has been WITNESSED, and
   * that distinction is the whole point. Delivering a signal is not the same
   * event as a process ending: a descendant can outlive the SIGKILL briefly, or
   * indefinitely in uninterruptible sleep, and a caller that treats the kill as
   * proof releases whatever the tree was holding while it is still running (two
   * narrower fixes to the same path each missed this).
   *
   * `false` means termination could NOT be established: the wait elapsed with
   * the group still present, or the platform offers no way to witness a tree
   * (see `stop`'s implementation). Callers must treat it as "still running".
   */
  stop(): Promise<boolean>;
  /** Resolves once the child has exited and `run()` has settled. */
  readonly exited: Promise<void>;
  /**
   * The child's pid — which, for a detached child, is also its process GROUP
   * id. Exposed so a caller (and the suite) can ask about the group directly
   * rather than inferring its state from this handle's own answers.
   */
  readonly pid: number | undefined;
  /**
   * When the child's own exit was noticed, `null` while it runs. `exited` can
   * come later: a descendant that holds an output pipe delays it, while the
   * system may hand the child's pid to another process.
   */
  readonly leaderExitedMs?: () => number | null;
}
