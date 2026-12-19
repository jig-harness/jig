// Scope: the two paths a dependency call takes through the circuit breaker and the
// shared outbound budget (design/hub-resilience.md, "One permit per probe"): an
// ordinary call, and the single-permit recovery probe. Both reserve the budget
// before they send, settle it once whatever happened, and report failures as values
// with closed codes; no thrown text and no reason ever leaves this module.
import type { TrustedFloor } from "./backoff.ts";
import {
  type BreakerRecord,
  type BreakerState,
  type HoldCause,
  type Moment,
  type ProbeClaim,
  type ProbeGrant,
  type ProbeResult,
  expireProbe,
  grantProbe,
  heldRefusal,
  openOnExhaustedFailure,
  raiseProbeFloor,
  recoverRecord,
  settleProbe,
} from "./breaker.ts";
import type { BreakerRegistry, KeyRegistration } from "./breaker-registry.ts";
import type { BreakerStore } from "./breaker-store.ts";
import {
  type Deadline,
  type HubClock,
  type TimeTrust,
  startDeadline,
} from "./clock.ts";
import { type Outcome, failed, ok } from "./outcome.ts";
import type { OutboundBudget, Reservation } from "./outbound-budget.ts";

export interface GovernedDependencies {
  readonly clock: HubClock;
  readonly store: BreakerStore;
  readonly budget: OutboundBudget;
  readonly registry: BreakerRegistry;
  readonly trust: TimeTrust;
}

function momentOf(clock: HubClock): Moment {
  return { nowMs: clock.wallMs(), sample: () => clock.sample() };
}

/** What the transport tells the governed path about one send. */
export type SendResult<Value> =
  | { readonly kind: "success"; readonly value: Value }
  | {
      readonly kind: "remote-failure";
      readonly cause: HoldCause;
      /** Whether the transport's own retries are spent. Only an exhausted failure opens a hold. */
      readonly exhausted: boolean;
      readonly floors?: readonly TrustedFloor[];
    }
  /** Quota waits, local contention, missing access, invalid replies and local cancellation never trip the breaker. */
  | {
      readonly kind: "refused";
      readonly code:
        | "quota-wait"
        | "local-contention"
        | "access-missing"
        | "invalid-reply"
        | "cancelled";
    };

type CallFailureCode =
  | HoldCause
  | "key-unregistered"
  | "deadline-passed"
  | "cancelled"
  | "quota-wait"
  | "local-contention"
  | "access-missing"
  | "invalid-reply"
  | "budget-exhausted"
  | "budget-unavailable"
  | "store-unavailable"
  | "defect";

/** What the caller may rely on after a failed call. */
interface CallEvidence {
  /** Requests that left the process: zero for a refusal. */
  readonly requests: 0 | 1;
  /** Whether the hold, not the dependency, refused the call. */
  readonly held: boolean;
  /** The wait in milliseconds when the hold names one. */
  readonly waitMs: number | null;
}

const UNSENT: CallEvidence = { requests: 0, held: false, waitMs: null };
const SENT: CallEvidence = { requests: 1, held: false, waitMs: null };

export interface CallRequest<Value> {
  readonly key: string;
  readonly cost: number;
  readonly deadline: Deadline;
  readonly send: (input: {
    destination: string;
    deadline: Deadline;
  }) => Promise<SendResult<Value>>;
}

async function releaseUnsent(
  budget: OutboundBudget,
  reservation: Reservation,
): Promise<void> {
  await budget.settle(reservation.id, { sent: false });
}

type CallOutcome<Value> = Outcome<Value, CallFailureCode, CallEvidence>;

/**
 * Whether the call may still go out: not cancelled, inside its deadline, the
 * store answering and the key not held. Answers the closed record it read, so
 * an exhausted failure opens the hold only on that revision.
 */
async function admitCall(
  deps: GovernedDependencies,
  request: CallRequest<unknown>,
): Promise<Outcome<BreakerRecord, CallFailureCode, CallEvidence>> {
  const read = await deps.store.read(request.key);
  if (request.deadline.aborted()) return failed("cancelled", UNSENT);
  if (request.deadline.expired()) return failed("deadline-passed", UNSENT);
  if (!read.ok) return failed("store-unavailable", UNSENT);
  const refusal = heldRefusal(read.value, deps.clock.wallMs());
  if (refusal !== null)
    return failed(refusal.cause, {
      requests: 0,
      held: true,
      waitMs: refusal.waitMs,
    });
  return ok(read.value);
}

/** The transport's answer, or `"thrown"` when it threw instead of answering. */
async function sendOnce<Value>(
  request: CallRequest<Value>,
  registration: KeyRegistration,
): Promise<SendResult<Value> | "thrown"> {
  try {
    return await request.send({
      destination: registration.destination,
      deadline: request.deadline,
    });
  } catch {
    return "thrown";
  }
}

/**
 * Read a sent call's answer. Local interruption is checked before the transport's
 * code: an aborted read the transport reports as unreachable never trips the breaker.
 */
async function interpret<Value>(
  deps: GovernedDependencies,
  request: CallRequest<Value>,
  admitted: BreakerRecord,
  result: SendResult<Value> | "thrown",
): Promise<CallOutcome<Value>> {
  if (result !== "thrown" && result.kind === "success") return ok(result.value);
  if (request.deadline.aborted()) return failed("cancelled", SENT);
  if (result === "thrown") return failed("defect", SENT);
  if (result.kind === "refused") return failed(result.code, SENT);
  if (!result.exhausted) return failed(result.cause, SENT);
  const registration = deps.registry.get(request.key);
  if (registration === undefined) return failed("key-unregistered", SENT);
  const opened = await deps.store.transact(request.key, (current) => {
    const next = openOnExhaustedFailure(
      current,
      registration,
      momentOf(deps.clock),
      {
        cause: result.cause,
        admittedRevision: admitted.revision,
        floors: result.floors ?? [],
      },
    );
    return { next, answer: next !== null };
  });
  return opened.ok
    ? failed(result.cause, SENT)
    : failed("store-unavailable", SENT);
}

/**
 * One ordinary attempt. A held key refuses at once with zero requests, charging
 * nothing and counting nothing. A closed key reserves the budget, checks again
 * that it may send (another call may have opened the hold meanwhile, and a refusal
 * then refunds the reservation), sends once, settles the reservation as sent and,
 * on an exhausted remote failure, opens the hold if the key is still the closed
 * revision the call was admitted under.
 */
export async function governedCall<Value>(
  deps: GovernedDependencies,
  request: CallRequest<Value>,
): Promise<CallOutcome<Value>> {
  const registration = deps.registry.get(request.key);
  if (registration === undefined) return failed("key-unregistered", UNSENT);
  const early = await admitCall(deps, request);
  if (!early.ok) return early;

  const reserved = await deps.budget.reserve({
    key: request.key,
    kind: "call",
    cost: request.cost,
  });
  if (!reserved.ok) return failed(reserved.failure.code, UNSENT);
  const admitted = await admitCall(deps, request);
  if (!admitted.ok) {
    await releaseUnsent(deps.budget, reserved.value);
    return admitted;
  }

  const result = await sendOnce(request, registration);
  await deps.budget.settle(reserved.value.id, { sent: true });
  return interpret(deps, request, admitted.value, result);
}

/** What the probe's one read came to, as the registered check classifies it. */
export type ProbeSend =
  | { readonly kind: "success" }
  | {
      readonly kind: "remote-failure";
      readonly cause: HoldCause;
      readonly floors?: readonly TrustedFloor[];
    }
  | { readonly kind: "cancelled" }
  /** A permanent refusal or an invalid check. */
  | { readonly kind: "stopped" };

export interface ProbeRequest {
  readonly key: string;
  /** The identity of the probe's owner. */
  readonly owner: string;
  readonly coordinatorFence: number;
  /** The coordinator's current fence, read again just before the send. */
  readonly currentFence: () => number;
  readonly cost: number;
  readonly signal?: AbortSignal;
  /** The one read. It is called at most once: a probe has no retry. */
  readonly send: (input: {
    destination: string;
    deadline: Deadline;
  }) => Promise<ProbeSend>;
}

export type ProbeRefusalCode =
  | "key-unregistered"
  | "no-safe-check"
  | "time-untrusted"
  | "probe-not-open"
  | "probe-not-due"
  | "probe-generation-exhausted"
  | "budget-exhausted"
  | "budget-unavailable"
  | "store-unavailable";

export interface ProbeReport {
  /** Whether the probe's one read left the process. */
  readonly sent: boolean;
  /** Whether the settlement matched the current permit and changed the breaker. A stale one only settled its own cost. */
  readonly applied: boolean;
  readonly state: BreakerState;
}

function classify(result: ProbeSend): ProbeResult {
  return result.kind === "remote-failure"
    ? {
        kind: "remote-failure",
        cause: result.cause,
        floors: result.floors ?? [],
      }
    : { kind: result.kind };
}

/** Whether a probe may be tried for the key now: registered, checkable, on trusted time, open and due. */
async function admitProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
): Promise<Outcome<KeyRegistration, ProbeRefusalCode>> {
  const registration = deps.registry.get(request.key);
  if (registration === undefined) return failed("key-unregistered");
  if (!registration.safeCheck) return failed("no-safe-check");
  if (!deps.trust.check().ok) return failed("time-untrusted");
  const read = await deps.store.read(request.key);
  if (!read.ok) return failed("store-unavailable");
  if (read.value.state !== "open") return failed("probe-not-open");
  if (
    read.value.nextProbeAtMs === null ||
    deps.clock.wallMs() < read.value.nextProbeAtMs
  )
    return failed("probe-not-due");
  return ok(registration);
}

/** Reserve the probe's cost on the shared budget; a refusal keeps the hold and raises its due time to the budget's reset. */
async function reserveProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
): Promise<Outcome<Reservation, ProbeRefusalCode>> {
  const reserved = await deps.budget.reserve({
    key: request.key,
    kind: "probe",
    cost: request.cost,
  });
  if (reserved.ok) return reserved;
  const resetAtMs = reserved.failure.resetAtMs;
  if (resetAtMs !== null)
    await deps.store.transact(request.key, (current) => ({
      next: raiseProbeFloor(current, resetAtMs),
      answer: null,
    }));
  return failed(reserved.failure.code);
}

type Granted = Extract<ProbeGrant, { granted: true }>;

/** Take the one permit; a refusal releases the reservation. */
async function takePermit(
  deps: GovernedDependencies,
  request: ProbeRequest,
  registration: KeyRegistration,
  reservation: Reservation,
): Promise<Outcome<Granted, ProbeRefusalCode>> {
  const decided = await deps.store.transact(request.key, (current) => {
    const grant = grantProbe(current, registration, momentOf(deps.clock), {
      owner: request.owner,
      coordinatorFence: request.coordinatorFence,
    });
    return { next: grant.record, answer: grant };
  });
  if (!decided.ok || !decided.value.granted) {
    await releaseUnsent(deps.budget, reservation);
    return failed(decided.ok ? refusalOf(decided.value) : "store-unavailable");
  }
  return ok(decided.value);
}

function refusalOf(grant: ProbeGrant): ProbeRefusalCode {
  return grant.granted ? "store-unavailable" : grant.refusal;
}

/**
 * The probe's one read, bound by the permit's lifetime on elapsed and wall time. The
 * fence and the remaining time are checked again just before the handoff.
 */
async function sendProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
  registration: KeyRegistration,
  grant: Granted,
): Promise<{ sent: boolean; result: ProbeResult }> {
  const deadline = startDeadline(deps.clock, {
    allowancesMs: [registration.probeLeaseMs],
    wallDeadlineMs: grant.record.probe?.expiresAtMs ?? 0,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  if (
    request.currentFence() !== grant.claim.coordinatorFence ||
    deadline.expired()
  )
    return { sent: false, result: { kind: "cancelled" } };
  let result: ProbeResult;
  try {
    result = classify(
      await request.send({ destination: registration.destination, deadline }),
    );
  } catch {
    result = { kind: "stopped" };
  }
  // Local interruption comes before the check's own answer, so a cancelled probe
  // never raises the backoff; and a success is current only when it arrived whole
  // and in time on elapsed time too.
  if (deadline.aborted() || (result.kind === "success" && deadline.expired()))
    result = { kind: "cancelled" };
  return { sent: true, result };
}

/**
 * One recovery probe for a held key, with exactly one send and no retry. Refusals
 * (untrusted time, no safe check, a spent budget, not due) keep the hold intact and
 * are charged nothing. A granted probe reserves the same budget as any attempt and
 * settles it once, even when its own settlement turns out stale.
 */
export async function runProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
): Promise<Outcome<ProbeReport, ProbeRefusalCode>> {
  const admitted = await admitProbe(deps, request);
  if (!admitted.ok) return admitted;
  const reserved = await reserveProbe(deps, request);
  if (!reserved.ok) return reserved;
  const granted = await takePermit(
    deps,
    request,
    admitted.value,
    reserved.value,
  );
  if (!granted.ok) return granted;
  const { sent, result } = await sendProbe(
    deps,
    request,
    admitted.value,
    granted.value,
  );
  await deps.budget.settle(reserved.value.id, { sent });
  return settleOnBreaker(deps, request.key, granted.value.claim, result, sent);
}

async function settleOnBreaker(
  deps: GovernedDependencies,
  key: string,
  claim: ProbeClaim,
  result: ProbeResult,
  sent: boolean,
): Promise<Outcome<ProbeReport, ProbeRefusalCode>> {
  const registration = deps.registry.get(key);
  if (registration === undefined) return failed("key-unregistered");
  const settled = await deps.store.transact(key, (current: BreakerRecord) => {
    const next = settleProbe(
      current,
      registration,
      momentOf(deps.clock),
      claim,
      result,
    );
    return {
      next,
      answer: { applied: next !== null, state: (next ?? current).state },
    };
  });
  if (!settled.ok) return failed("store-unavailable");
  return ok({ sent, ...settled.value });
}

/** Reopen a key whose probe permit ran out (the scheduler's check on a timed wake). */
export async function expireProbeLease(
  deps: GovernedDependencies,
  key: string,
): Promise<
  Outcome<{ reopened: boolean }, "key-unregistered" | "store-unavailable">
> {
  const registration = deps.registry.get(key);
  if (registration === undefined) return failed("key-unregistered");
  const done = await deps.store.transact(key, (current) => {
    const next = expireProbe(current, registration, momentOf(deps.clock));
    return { next, answer: { reopened: next !== null } };
  });
  return done.ok ? ok(done.value) : failed("store-unavailable");
}

/** Move a key to a new recovery epoch after a restart or restore. */
export async function recoverKey(
  deps: GovernedDependencies,
  key: string,
  recoveryEpoch: number,
): Promise<
  Outcome<{ advanced: boolean }, "key-unregistered" | "store-unavailable">
> {
  const registration = deps.registry.get(key);
  if (registration === undefined) return failed("key-unregistered");
  const done = await deps.store.transact(key, (current) => {
    const next = recoverRecord(
      current,
      registration,
      momentOf(deps.clock),
      recoveryEpoch,
    );
    return { next, answer: { advanced: next !== null } };
  });
  return done.ok ? ok(done.value) : failed("store-unavailable");
}
