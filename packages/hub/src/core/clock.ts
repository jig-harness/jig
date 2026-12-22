// Scope: the hub's clock and cancellation port, the deadline that bounds one call by
// both elapsed and wall time, and the check that wall time can be trusted
// (design/hub-resilience.md, "What time a decision uses"). The core never reads a
// platform timer; an adapter supplies the port.
import { type Outcome, failed, ok } from "./outcome.ts";

/**
 * The [clock source](../../../../GLOSSARY.md#clock-source) every transport and
 * supervisor receives.
 */
export interface HubClock {
  /** Hub time in integer milliseconds since the epoch: store deadlines, waits and leases. */
  wallMs(): number;
  /** Elapsed time in this process: never persisted, never compared across restarts. */
  monotonicMs(): number;
  /**
   * Wait `ms` milliseconds. Resolves `"aborted"` as soon as `signal` aborts.
   * Leaves neither a timer nor a listener behind, on either outcome.
   */
  sleep(ms: number, signal?: AbortSignal): Promise<"elapsed" | "aborted">;
  /** An independent draw in `[0, 1)`, to vary a delay. */
  sample(): number;
}

/** The time one call may still use, by elapsed and by wall time. */
export interface Deadline {
  /** The smaller of the remaining elapsed and wall allowances, never below zero. */
  remainingMs(): number;
  /** Whether the allowance is spent or the caller cancelled. */
  expired(): boolean;
  /** Whether the caller cancelled. */
  aborted(): boolean;
  /** The caller's cancellation, for a wait to pass on. */
  readonly signal: AbortSignal | undefined;
}

export interface DeadlineOptions {
  /**
   * Every lifetime the call must fit in (lease, grant, evidence), as elapsed
   * milliseconds remaining at entry. The smallest binds the call.
   */
  readonly allowancesMs: readonly number[];
  /** The wall time at which a stored deadline ends the call, when one exists. */
  readonly wallDeadlineMs?: number;
  readonly signal?: AbortSignal;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Bound a call at its entry. The elapsed allowance is the smallest given and
 * counts only monotonic time, so a wall clock stepped backwards cannot extend
 * the call; the wall deadline counts wall time, so a step forwards shortens it.
 */
export function startDeadline(
  clock: HubClock,
  options: DeadlineOptions,
): Deadline {
  const startedAt = clock.monotonicMs();
  const allowanceMs = Math.min(
    ...options.allowancesMs.map(nonNegative),
    Number.MAX_SAFE_INTEGER,
  );
  const wallDeadlineMs = options.wallDeadlineMs ?? Number.POSITIVE_INFINITY;
  const signal = options.signal;
  const aborted = () => signal?.aborted === true;
  const remainingMs = () => {
    if (aborted()) return 0;
    const elapsedLeft = allowanceMs - (clock.monotonicMs() - startedAt);
    const wallLeft =
      wallDeadlineMs === Number.POSITIVE_INFINITY
        ? wallDeadlineMs
        : wallDeadlineMs - clock.wallMs();
    // A reading that is not a number ends the call rather than lifting its bound.
    if (Number.isNaN(elapsedLeft) || Number.isNaN(wallLeft)) return 0;
    return Math.max(0, Math.min(elapsedLeft, wallLeft));
  };
  return { remainingMs, expired: () => remainingMs() <= 0, aborted, signal };
}

/** How a bounded wait ended. */
export type WaitEnd = "elapsed" | "aborted" | "deadline";

/**
 * The longest single delay a signed 32-bit platform timer accepts without
 * overflowing and firing at once (`2^31 - 1` ms, ~24.85 days).
 */
export const MAX_SLEEP_MS = 2_147_483_647;

/**
 * The longest one sleep may last without rechecking the deadline: a wall-clock
 * step must end a bounded wait on the next wake, and no platform timer is
 * notified of one.
 */
export const WALL_RECHECK_MS = 1_000;

/**
 * Wait up to `ms`, never past the deadline. Each sleep lasts at most
 * `WALL_RECHECK_MS`, and both clocks are checked again on every wake, since a
 * timed wake is only a reason to check and a wall step does not wake a timer.
 */
export async function waitWithin(
  clock: HubClock,
  deadline: Deadline,
  ms: number,
): Promise<WaitEnd> {
  if (deadline.aborted()) return "aborted";
  const wanted = nonNegative(ms);
  let waited = 0;
  while (waited < wanted) {
    if (deadline.aborted()) return "aborted";
    const remaining = deadline.remainingMs();
    if (remaining <= 0 || deadline.expired()) return "deadline";
    const allowed = Math.min(wanted - waited, remaining, WALL_RECHECK_MS);
    const woke = await clock.sleep(allowed, deadline.signal);
    if (woke === "aborted" || deadline.aborted()) return "aborted";
    if (deadline.expired()) return "deadline";
    waited += allowed;
  }
  if (deadline.expired()) return "deadline";
  return "elapsed";
}

export interface TimeTrustOptions {
  /** The largest difference between wall and elapsed progress that needs no explanation. */
  readonly acceptedSkewMs: number;
  /** How long after an unexplained step time stays untrusted. */
  readonly settleMs: number;
}

/** Whether a decision that needs wall time may use it. */
export interface TimeTrust {
  /** Read both clocks, compare their progress since the last check and answer. */
  check(): Outcome<true, "time-untrusted">;
}

/**
 * Compare how far wall time and elapsed time moved between two checks. A
 * step beyond the accepted skew, either way, a wall time that is not a
 * positive whole number, or an elapsed reading that is not a finite
 * non-negative number marks time untrusted until `settleMs` of elapsed
 * time has passed without another step. Invalid options fail closed.
 */
export function createTimeTrust(
  clock: HubClock,
  options: TimeTrustOptions,
): TimeTrust {
  const validOptions =
    Number.isFinite(options.acceptedSkewMs) &&
    options.acceptedSkewMs >= 0 &&
    Number.isFinite(options.settleMs) &&
    options.settleMs >= 0;
  const validWall = (wall: number) => Number.isSafeInteger(wall) && wall > 0;
  const validMono = (mono: number) => Number.isFinite(mono) && mono >= 0;
  let lastWall = validOptions ? clock.wallMs() : 0;
  let lastMono = validOptions ? clock.monotonicMs() : 0;
  let haveBaseline = validOptions && validWall(lastWall) && validMono(lastMono);
  let settleAfterInvalid = false;
  let untrustedUntilMono = Number.NEGATIVE_INFINITY;
  return {
    check() {
      if (!validOptions) return failed("time-untrusted");
      const wall = clock.wallMs();
      const mono = clock.monotonicMs();
      if (!validMono(mono) || !validWall(wall)) {
        // An invalid reading cannot establish or be compared to a baseline:
        // fail closed and settle the anomaly on the next valid reading.
        settleAfterInvalid = true;
        return failed("time-untrusted");
      }
      if (!haveBaseline || settleAfterInvalid) {
        haveBaseline = true;
        settleAfterInvalid = false;
        lastWall = wall;
        lastMono = mono;
        untrustedUntilMono = mono + options.settleMs;
        return failed("time-untrusted");
      }
      const skew = Math.abs(wall - lastWall - (mono - lastMono));
      if (!(skew <= options.acceptedSkewMs))
        untrustedUntilMono = mono + options.settleMs;
      lastWall = wall;
      lastMono = mono;
      if (mono < untrustedUntilMono || !(skew <= options.acceptedSkewMs))
        return failed("time-untrusted");
      return ok(true);
    },
  };
}
