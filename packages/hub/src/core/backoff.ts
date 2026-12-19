// Scope: the delay before a held dependency is tried again (design/hub-resilience.md,
// "What time a decision uses"). Pure arithmetic: the caller draws the sample once,
// under the writer, and persists the result, so a restart or replay never draws
// a replacement.
import { type Outcome, failed, ok } from "./outcome.ts";

/** A transport's positive base delay and its cap, in milliseconds. */
export interface BackoffPolicy {
  readonly baseMs: number;
  readonly capMs: number;
}

/** A server or quota time before which no attempt may start. */
export interface TrustedFloor {
  /** Wall time in milliseconds since the epoch. */
  readonly atMs: number;
  /** Whether the floor was verified; an unverified floor needs an operator. */
  readonly trusted: boolean;
}

export type BackoffFailureCode =
  | "backoff-policy-invalid"
  | "backoff-sample-invalid"
  | "backoff-overflow"
  | "backoff-floor-unverified";

export interface Backoff {
  readonly delayMs: number;
  readonly dueAtMs: number;
}

export function policyIsValid(policy: BackoffPolicy): boolean {
  return (
    Number.isSafeInteger(policy.baseMs) &&
    Number.isSafeInteger(policy.capMs) &&
    policy.baseMs > 0 &&
    policy.capMs >= policy.baseMs
  );
}

/** The interval after `failures` consecutive exhausted failures: base doubled each time, saturating at the cap. */
function intervalMs(policy: BackoffPolicy, failures: number): number {
  let interval = policy.baseMs;
  for (let step = 1; step < failures && interval < policy.capMs; step += 1)
    interval = Math.min(policy.capMs, interval * 2);
  return interval;
}

/**
 * Choose a whole millisecond in the upper half of the interval for `failures`
 * (at least 1) consecutive exhausted failures, then take the later of that
 * due time and every trusted floor. An overflow or an unverified floor is
 * a failure the caller turns into an operator hold.
 */
export function chooseBackoff(input: {
  readonly policy: BackoffPolicy;
  readonly failures: number;
  readonly sample: number;
  readonly nowMs: number;
  readonly floors: readonly TrustedFloor[];
}): Outcome<Backoff, BackoffFailureCode> {
  const { policy, sample, nowMs } = input;
  if (!policyIsValid(policy) || !Number.isSafeInteger(input.failures))
    return failed("backoff-policy-invalid");
  if (!(sample >= 0 && sample < 1)) return failed("backoff-sample-invalid");
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    return failed("backoff-overflow");
  const interval = intervalMs(policy, Math.max(1, input.failures));
  // The upper half of [0, interval] starts at its midpoint, rounded up so a
  // one-millisecond interval still yields a whole millisecond, never zero.
  const lower = Math.ceil(interval / 2);
  const choices = interval - lower + 1;
  const delayMs = lower + Math.min(choices - 1, Math.floor(sample * choices));
  let dueAtMs = nowMs + delayMs;
  for (const floor of input.floors) {
    if (!floor.trusted || !Number.isSafeInteger(floor.atMs))
      return failed("backoff-floor-unverified");
    dueAtMs = Math.max(dueAtMs, floor.atMs);
  }
  if (!Number.isSafeInteger(dueAtMs)) return failed("backoff-overflow");
  return ok({ delayMs, dueAtMs });
}
