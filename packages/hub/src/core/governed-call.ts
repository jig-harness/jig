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
  resumeStopped,
  settleProbe,
} from "./breaker.ts";
import type { BreakerRegistry, KeyRegistration } from "./breaker-registry.ts";
import type { BreakerStore } from "./breaker-store.ts";
import { bounded, type Bound } from "./bounded-wait.ts";
import {
  type Deadline,
  type HubClock,
  type TimeTrust,
  startDeadline,
} from "./clock.ts";
import { type Outcome, failed, ok } from "./outcome.ts";
import type {
  AttemptRequest,
  BudgetRefusal,
  BudgetRefusalCode,
  OutboundBudget,
  Reservation,
} from "./outbound-budget.ts";

export interface GovernedDependencies {
  readonly clock: HubClock;
  readonly store: BreakerStore;
  readonly budget: OutboundBudget;
  readonly registry: BreakerRegistry;
  readonly trust: TimeTrust;
}

function waitUntil(clock: HubClock, atMs: number | null): number | null {
  return atMs === null ? null : Math.max(0, atMs - clock.wallMs());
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
      /** When a spent quota returns, if the dependency says so. */
      readonly resetAtMs?: number;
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
  | "reservation-unknown"
  | "store-unavailable"
  | "defect";

/**
 * A budget operation that did not complete, with what reconciles it: settle
 * the same reservation again (`reservationId`), or settle the request by its
 * own `requestId` with `settleRequest` when no reservation was acknowledged.
 */
export interface UnsettledBudget {
  readonly code: "budget-unavailable" | "reservation-unknown";
  /** The acknowledged reservation's id, or null when the reserve never answered. */
  readonly reservationId: string | null;
  readonly sent: boolean;
  /** The request to reconcile against the budget when no reservation id was acknowledged. */
  readonly request?: AttemptRequest;
}

/** What the caller may rely on after a failed call. */
interface CallEvidence {
  /** Requests that left the process: zero for a refusal. */
  readonly requests: 0 | 1;
  /** Whether the hold, not the dependency, refused the call. */
  readonly held: boolean;
  /** The wait in milliseconds when the hold, the spent budget or the
   * dependency's own quota names one. */
  readonly waitMs: number | null;
  /** A settlement that did not complete; the charge stays until reconciled. */
  readonly reconciliation?: UnsettledBudget;
}

const UNSENT: CallEvidence = { requests: 0, held: false, waitMs: null };
const SENT: CallEvidence = { requests: 1, held: false, waitMs: null };
const INTERRUPT = {
  cancelled: "cancelled",
  deadline: "deadline-passed",
} as const;

type Reconciled<Evidence extends object> = Evidence & {
  readonly reconciliation?: UnsettledBudget;
};

function withReconciliation<Evidence extends object>(
  evidence: Evidence,
  reconciliation: UnsettledBudget | null,
): Reconciled<Evidence> {
  return reconciliation === null ? evidence : { ...evidence, reconciliation };
}

function interrupted<Code extends string>(
  kind: "cancelled" | "deadline",
  codes: { readonly cancelled: Code; readonly deadline: Code },
): Code {
  return kind === "cancelled" ? codes.cancelled : codes.deadline;
}

export interface CallRequest<Value> {
  readonly key: string;
  readonly cost: number;
  readonly deadline: Deadline;
  /** The caller's durable unique identity for this attempt. */
  readonly requestId: string;
  readonly send: (input: {
    destination: string;
    deadline: Deadline;
  }) => Promise<SendResult<Value>>;
}

/** Microtask turns a late reservation answer may use to be refunded before the call returns. */
const LATE_RESERVE_TURNS = 512;

/**
 * A reserve whose acknowledgement never arrived is reported as bounded
 * uncertainty; the request is returned so a reconciler can settle it later.
 * A reservation that answers promptly is refunded before return, and one that
 * answers later is refunded in a cleanup turn, never awaited indefinitely.
 * A cleanup that does not complete leaves the reservation retained, so the
 * returned request still settles it.
 */
async function unacknowledgedReserve(
  deps: GovernedDependencies,
  request: AttemptRequest,
  late: Promise<Bound<Outcome<Reservation, BudgetRefusalCode, BudgetRefusal>>>,
): Promise<UnsettledBudget | null> {
  let answered = false;
  let waiting = true;
  let answer: Bound<
    Outcome<Reservation, BudgetRefusalCode, BudgetRefusal>
  > | null = null;
  const settleLate = (
    settled: Bound<Outcome<Reservation, BudgetRefusalCode, BudgetRefusal>>,
  ): void => {
    if (answered) return;
    answered = true;
    answer = settled;
    // The bounded window has ended, so the late answer is refunded here
    // instead of being left charged; a failed cleanup keeps it reserved
    // for the returned request's settleRequest.
    if (!waiting && settled.kind === "done" && settled.value.ok) {
      const cleanup = startDeadline(deps.clock, { allowancesMs: [0] });
      void releaseUnsent(deps, cleanup, settled.value.value);
    }
  };
  void late.then(settleLate);
  for (let turn = 0; turn < LATE_RESERVE_TURNS && !answered; turn += 1)
    await Promise.resolve();
  waiting = false;
  const owed: UnsettledBudget = {
    code: "budget-unavailable",
    reservationId: null,
    sent: false,
    request,
  };
  if (!answered || answer === null) return owed;
  const settled = answer as Bound<
    Outcome<Reservation, BudgetRefusalCode, BudgetRefusal>
  >;
  // A late rejection may follow a charge whose answer was lost, so the
  // request identity stays owed; only a refusal the budget answered is clear.
  if (settled.kind !== "done") return owed;
  if (!settled.value.ok) return null;
  const cleanup = startDeadline(deps.clock, { allowancesMs: [0] });
  return releaseUnsent(deps, cleanup, settled.value.value);
}

/** The deadline handed to a child: its signal is the bounded operation's own. */
function boundDeadline(deadline: Deadline, signal: AbortSignal): Deadline {
  return {
    remainingMs: () => (signal.aborted ? 0 : deadline.remainingMs()),
    expired: () => signal.aborted || deadline.expired(),
    aborted: () => signal.aborted,
    signal,
  };
}

/**
 * A settlement still runs after its call's deadline or cancellation has ended,
 * in one bounded cleanup turn, so a reservation is refunded or recorded sent
 * rather than left unreserved. Its outcome still reports a failure the caller
 * can reconcile.
 */
function cleanupWait(
  deps: GovernedDependencies,
  deadline: Deadline,
): { readonly deadline: Deadline; readonly invokeExpired: boolean } {
  if (!deadline.aborted() && !deadline.expired())
    return { deadline, invokeExpired: false };
  return {
    deadline: startDeadline(deps.clock, { allowancesMs: [0] }),
    invokeExpired: true,
  };
}

/**
 * Settle one reservation within the deadline and report a failure to the caller
 * instead of ignoring it. The budget's settlement is idempotent, so a caller
 * that reads `reconciliation` settles the same reservation again. A settlement
 * whose deadline has already ended still runs a cleanup turn.
 */
async function settleReservation(
  deps: GovernedDependencies,
  deadline: Deadline,
  reservationId: string,
  sent: boolean,
): Promise<UnsettledBudget | null> {
  const wait = cleanupWait(deps, deadline);
  const settled = await bounded(
    deps.clock,
    wait.deadline,
    (signal) => deps.budget.settle(reservationId, { sent }, signal),
    { invokeExpired: wait.invokeExpired },
  );
  if (settled.kind === "done" && settled.value.ok) return null;
  const code =
    settled.kind === "done" && !settled.value.ok
      ? settled.value.failure.code
      : "budget-unavailable";
  return { code, reservationId, sent };
}

async function releaseUnsent(
  deps: GovernedDependencies,
  deadline: Deadline,
  reservation: Reservation,
): Promise<UnsettledBudget | null> {
  return settleReservation(deps, deadline, reservation.id, false);
}

type CallOutcome<Value> = Outcome<Value, CallFailureCode, CallEvidence>;

type ReadRecord =
  | { readonly ok: true; readonly record: BreakerRecord }
  | {
      readonly ok: false;
      readonly code: "cancelled" | "deadline-passed" | "store-unavailable";
    };

async function readRecord(
  deps: GovernedDependencies,
  key: string,
  deadline: Deadline,
): Promise<ReadRecord> {
  const read = await bounded(deps.clock, deadline, (signal) =>
    deps.store.read(key, signal),
  );
  if (read.kind === "cancelled" || read.kind === "deadline")
    return { ok: false, code: interrupted(read.kind, INTERRUPT) };
  if (read.kind === "threw" || !read.value.ok)
    return { ok: false, code: "store-unavailable" };
  return { ok: true, record: read.value.value };
}

/**
 * Whether the call may still go out: not cancelled, inside its deadline, the
 * store answering and the key not held. Answers the closed record it read, so
 * an exhausted failure opens the hold only on that revision.
 */
async function admitCall(
  deps: GovernedDependencies,
  request: CallRequest<unknown>,
): Promise<Outcome<BreakerRecord, CallFailureCode, CallEvidence>> {
  if (request.deadline.aborted()) return failed("cancelled", UNSENT);
  if (request.deadline.expired()) return failed("deadline-passed", UNSENT);
  const read = await readRecord(deps, request.key, request.deadline);
  if (!read.ok) return failed(read.code, UNSENT);
  if (request.deadline.aborted()) return failed("cancelled", UNSENT);
  if (request.deadline.expired()) return failed("deadline-passed", UNSENT);
  const refusal = heldRefusal(read.record, deps.clock.wallMs());
  if (refusal === null) return ok(read.record);
  return failed(refusal.cause, {
    requests: 0,
    held: true,
    waitMs: refusal.waitMs,
  });
}

type SendAttempt<Value> =
  | { readonly end: "done"; readonly result: SendResult<Value> | "thrown" }
  | { readonly end: "cancelled" }
  | { readonly end: "deadline" };

/** The transport's answer, bounded by the call's deadline and cancellation. */
async function sendOnce<Value>(
  deps: GovernedDependencies,
  request: CallRequest<Value>,
  registration: KeyRegistration,
): Promise<SendAttempt<Value>> {
  const sent = await bounded(deps.clock, request.deadline, (signal) =>
    request.send({
      destination: registration.destination,
      deadline: boundDeadline(request.deadline, signal),
    }),
  );
  if (sent.kind === "cancelled" || sent.kind === "deadline")
    return { end: sent.kind };
  if (sent.kind === "threw") return { end: "done", result: "thrown" };
  return { end: "done", result: sent.value };
}

type ExhaustedFailure = Extract<
  SendResult<unknown>,
  { kind: "remote-failure" }
>;

/**
 * Read a sent call's answer. Local interruption is checked before the transport's
 * code, including a success: an aborted or expired call never reports success and
 * never trips the breaker.
 */
async function interpret<Value>(
  deps: GovernedDependencies,
  request: CallRequest<Value>,
  admitted: BreakerRecord,
  result: SendResult<Value> | "thrown",
): Promise<CallOutcome<Value>> {
  if (request.deadline.aborted()) return failed("cancelled", SENT);
  if (request.deadline.expired()) return failed("deadline-passed", SENT);
  if (result === "thrown") return failed("defect", SENT);
  if (result.kind === "success") return ok(result.value);
  if (result.kind === "refused")
    return failed(result.code, {
      ...SENT,
      waitMs: waitUntil(deps.clock, result.resetAtMs ?? null),
    });
  if (!result.exhausted) return failed(result.cause, SENT);
  return openHold(deps, request, admitted, result);
}

async function openHold<Value>(
  deps: GovernedDependencies,
  request: CallRequest<Value>,
  admitted: BreakerRecord,
  result: ExhaustedFailure,
): Promise<CallOutcome<Value>> {
  const registration = deps.registry.get(request.key);
  if (registration === undefined) return failed("key-unregistered", SENT);
  const opened = await bounded(deps.clock, request.deadline, (signal) =>
    deps.store.transact(
      request.key,
      (current) => {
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
      },
      signal,
    ),
  );
  if (opened.kind === "cancelled" || opened.kind === "deadline")
    return failed(interrupted(opened.kind, INTERRUPT), SENT);
  if (opened.kind === "threw" || !opened.value.ok)
    return failed("store-unavailable", SENT);
  return opened.value.value
    ? failed(result.cause, SENT)
    : failed("store-unavailable", SENT);
}

type ReserveResult =
  | { readonly ok: true; readonly reservation: Reservation }
  | {
      readonly ok: false;
      readonly code: "cancelled" | "deadline-passed" | BudgetRefusalCode;
      readonly resetAtMs: number | null;
      readonly reconciliation: UnsettledBudget | null;
    };

async function reserveOnBudget(
  deps: GovernedDependencies,
  request: AttemptRequest,
  deadline: Deadline,
): Promise<ReserveResult> {
  const reserved = await bounded(deps.clock, deadline, (signal) =>
    deps.budget.reserve(request, signal),
  );
  if (reserved.kind === "cancelled" || reserved.kind === "deadline")
    return {
      ok: false,
      code: interrupted(reserved.kind, INTERRUPT),
      resetAtMs: null,
      reconciliation: await unacknowledgedReserve(deps, request, reserved.late),
    };
  // A reserve that threw may still have charged before its answer was lost,
  // so the caller keeps the request identity that reconciles it.
  if (reserved.kind === "threw")
    return {
      ok: false,
      code: "budget-unavailable",
      resetAtMs: null,
      reconciliation: {
        code: "budget-unavailable",
        reservationId: null,
        sent: false,
        request,
      },
    };
  if (!reserved.value.ok)
    return {
      ok: false,
      code: reserved.value.failure.code,
      resetAtMs: reserved.value.failure.resetAtMs ?? null,
      reconciliation: null,
    };
  return { ok: true, reservation: reserved.value.value };
}

async function reserveCall(
  deps: GovernedDependencies,
  request: CallRequest<unknown>,
): Promise<CallOutcome<Reservation>> {
  const reserved = await reserveOnBudget(
    deps,
    {
      key: request.key,
      kind: "call",
      cost: request.cost,
      requestId: request.requestId,
    },
    request.deadline,
  );
  if (reserved.ok) return ok(reserved.reservation);
  const waitMs = waitUntil(deps.clock, reserved.resetAtMs);
  return failed(
    reserved.code,
    withReconciliation({ ...UNSENT, waitMs }, reserved.reconciliation),
  );
}

async function completeCall<Value>(
  deps: GovernedDependencies,
  request: CallRequest<Value>,
  registration: KeyRegistration,
  admitted: BreakerRecord,
  reservation: Reservation,
): Promise<CallOutcome<Value>> {
  const sent = await sendOnce(deps, request, registration);
  // Local interruption is checked when the transport answer arrives, before
  // any settlement can consume the call's remaining time.
  if (sent.end !== "done") {
    const reconciliation = await settleReservation(
      deps,
      request.deadline,
      reservation.id,
      true,
    );
    return failed(
      interrupted(sent.end, INTERRUPT),
      withReconciliation(SENT, reconciliation),
    );
  }
  if (request.deadline.aborted() || request.deadline.expired()) {
    const reconciliation = await settleReservation(
      deps,
      request.deadline,
      reservation.id,
      true,
    );
    return failed(
      request.deadline.aborted() ? "cancelled" : "deadline-passed",
      withReconciliation(SENT, reconciliation),
    );
  }
  // The breaker's decision uses the timely transport result; a slow
  // settlement cannot turn it into a deadline failure.
  const outcome = await interpret(deps, request, admitted, sent.result);
  const reconciliation = await settleReservation(
    deps,
    request.deadline,
    reservation.id,
    true,
  );
  if (!outcome.ok)
    return failed(
      outcome.failure.code,
      withReconciliation(outcome.failure, reconciliation),
    );
  if (reconciliation !== null)
    return failed(reconciliation.code, { ...SENT, reconciliation });
  return outcome;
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
  const reserved = await reserveCall(deps, request);
  if (!reserved.ok) return reserved;
  const admitted = await admitCall(deps, request);
  if (!admitted.ok) {
    const reconciliation = await releaseUnsent(
      deps,
      request.deadline,
      reserved.value,
    );
    return failed(
      admitted.failure.code,
      withReconciliation(admitted.failure, reconciliation),
    );
  }
  return completeCall(
    deps,
    request,
    registration,
    admitted.value,
    reserved.value,
  );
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
  /** The caller's durable unique identity for this attempt. */
  readonly requestId: string;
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

type ProbeRefusalCode =
  | "key-unregistered"
  | "no-safe-check"
  | "time-untrusted"
  | "cancelled"
  | "deadline-passed"
  | "probe-not-open"
  | "probe-not-due"
  | "probe-generation-exhausted"
  | "budget-exhausted"
  | "budget-unavailable"
  | "reservation-unknown"
  | "store-unavailable";

interface ProbeEvidence {
  readonly reconciliation?: UnsettledBudget;
}

export interface ProbeReport {
  /** Whether the probe's one read left the process. */
  readonly sent: boolean;
  /** Whether the settlement matched the current permit and changed the breaker. A stale one only settled its own cost. */
  readonly applied: boolean;
  readonly state: BreakerState;
  /** A budget settlement that did not complete; the reservation stays charged until reconciled. */
  readonly reconciliation?: UnsettledBudget;
}

type ProbeOutcome<Value> = Outcome<Value, ProbeRefusalCode, ProbeEvidence>;

function classify(result: ProbeSend): ProbeResult {
  return result.kind === "remote-failure"
    ? {
        kind: "remote-failure",
        cause: result.cause,
        floors: result.floors ?? [],
      }
    : { kind: result.kind };
}

function isDue(record: BreakerRecord, nowMs: number): boolean {
  return record.nextProbeAtMs !== null && nowMs >= record.nextProbeAtMs;
}

/** Whether a probe may be tried for the key now: on trusted time, open and due. */
async function admitProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
  registration: KeyRegistration,
  deadline: Deadline,
): Promise<ProbeOutcome<KeyRegistration>> {
  if (request.signal?.aborted === true) return failed("cancelled");
  if (!deps.trust.check().ok) return failed("time-untrusted");
  const read = await readRecord(deps, request.key, deadline);
  if (!read.ok) return failed(read.code);
  if (deadline.aborted()) return failed("cancelled");
  if (deadline.expired()) return failed("deadline-passed");
  if (read.record.state !== "open") return failed("probe-not-open");
  if (!isDue(read.record, deps.clock.wallMs())) return failed("probe-not-due");
  return ok(registration);
}

async function raiseFloor(
  deps: GovernedDependencies,
  key: string,
  resetAtMs: number | null,
  deadline: Deadline,
): Promise<void> {
  if (resetAtMs === null) return;
  await bounded(deps.clock, deadline, (signal) =>
    deps.store.transact(
      key,
      (current) => ({
        next: raiseProbeFloor(current, resetAtMs),
        answer: null,
      }),
      signal,
    ),
  );
}

/** Reserve the probe's cost on the shared budget; a refusal keeps the hold and raises its due time to the budget's reset. */
async function reserveProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
  deadline: Deadline,
): Promise<ProbeOutcome<Reservation>> {
  const reserved = await reserveOnBudget(
    deps,
    {
      key: request.key,
      kind: "probe",
      cost: request.cost,
      requestId: request.requestId,
    },
    deadline,
  );
  if (reserved.ok) return ok(reserved.reservation);
  if (reserved.code === "budget-exhausted")
    await raiseFloor(deps, request.key, reserved.resetAtMs, deadline);
  return failed(reserved.code, withReconciliation({}, reserved.reconciliation));
}

type Granted = Extract<ProbeGrant, { granted: true }>;

type GrantedPermit = Granted;

function refusalOf(grant: ProbeGrant): ProbeRefusalCode {
  return grant.granted ? "store-unavailable" : grant.refusal;
}

async function releasePermit(
  deps: GovernedDependencies,
  deadline: Deadline,
  reservation: Reservation,
  code: ProbeRefusalCode,
): Promise<ProbeOutcome<GrantedPermit>> {
  const reconciliation = await releaseUnsent(deps, deadline, reservation);
  return failed(code, withReconciliation({}, reconciliation));
}

async function acceptPermit(
  deps: GovernedDependencies,
  deadline: Deadline,
  reservation: Reservation,
  answer: ProbeGrant | null,
): Promise<ProbeOutcome<GrantedPermit>> {
  if (answer === null)
    return releasePermit(deps, deadline, reservation, "time-untrusted");
  if (!answer.granted)
    return releasePermit(deps, deadline, reservation, refusalOf(answer));
  return ok(answer);
}

/**
 * Take the one permit; a refusal releases the reservation. Time trust is
 * checked at this serialized decision, on the latest record read under the
 * store's writer.
 */
async function takePermit(
  deps: GovernedDependencies,
  request: ProbeRequest,
  registration: KeyRegistration,
  reservation: Reservation,
  deadline: Deadline,
): Promise<ProbeOutcome<GrantedPermit>> {
  const decided = await bounded(deps.clock, deadline, (signal) =>
    deps.store.transact<ProbeGrant | null>(
      request.key,
      (current) => {
        if (!deps.trust.check().ok) return { next: null, answer: null };
        const grant = grantProbe(current, registration, momentOf(deps.clock), {
          owner: request.owner,
          coordinatorFence: request.coordinatorFence,
        });
        return { next: grant.record, answer: grant };
      },
      signal,
    ),
  );
  if (decided.kind === "cancelled" || decided.kind === "deadline")
    return releasePermit(
      deps,
      deadline,
      reservation,
      interrupted(decided.kind, INTERRUPT),
    );
  if (decided.kind === "threw" || !decided.value.ok)
    return releasePermit(deps, deadline, reservation, "store-unavailable");
  return acceptPermit(deps, deadline, reservation, decided.value.value);
}

function maySendProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
  grant: GrantedPermit,
  probeDeadline: Deadline,
  remaining: number,
): boolean {
  if (request.currentFence() !== grant.claim.coordinatorFence) return false;
  if (probeDeadline.aborted() || probeDeadline.expired()) return false;
  if (remaining <= 0) return false;
  return deps.trust.check().ok;
}

function probeResultOf(attempted: Bound<ProbeSend>): ProbeResult {
  if (attempted.kind === "cancelled" || attempted.kind === "deadline")
    return { kind: "cancelled" };
  if (attempted.kind === "threw") return { kind: "stopped" };
  return classify(attempted.value);
}

/**
 * The probe's one read, bound by the permit's lifetime on elapsed and wall time.
 * The fence, time trust and remaining time are checked again just before the
 * handoff; the elapsed allowance counts from the probe's entry, so the wait
 * for the transaction's response is charged to the lease too.
 */
async function sendProbe(
  deps: GovernedDependencies,
  request: ProbeRequest,
  registration: KeyRegistration,
  grant: GrantedPermit,
  probeDeadline: Deadline,
): Promise<{ sent: boolean; result: ProbeResult }> {
  const remaining = probeDeadline.remainingMs();
  if (!maySendProbe(deps, request, grant, probeDeadline, remaining))
    return { sent: false, result: { kind: "cancelled" } };
  const deadline = startDeadline(deps.clock, {
    allowancesMs: [remaining],
    wallDeadlineMs: grant.record.probe?.expiresAtMs ?? 0,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const attempted = await bounded(deps.clock, deadline, (signal) =>
    request.send({
      destination: registration.destination,
      deadline: boundDeadline(deadline, signal),
    }),
  );
  const result = probeResultOf(attempted);
  // Local interruption comes before the check's own answer, so a cancelled probe
  // never raises the backoff; and a success is current only when it arrived whole
  // and in time on elapsed time too.
  const stale =
    deadline.aborted() || (result.kind === "success" && deadline.expired());
  return { sent: true, result: stale ? { kind: "cancelled" } : result };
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
): Promise<ProbeOutcome<ProbeReport>> {
  const registration = deps.registry.get(request.key);
  if (registration === undefined) return failed("key-unregistered");
  if (!registration.safeCheck) return failed("no-safe-check");
  const deadline = startDeadline(deps.clock, {
    allowancesMs: [registration.probeLeaseMs],
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const admitted = await admitProbe(deps, request, registration, deadline);
  if (!admitted.ok) return admitted;
  const reserved = await reserveProbe(deps, request, deadline);
  if (!reserved.ok) return reserved;
  const granted = await takePermit(
    deps,
    request,
    admitted.value,
    reserved.value,
    deadline,
  );
  if (!granted.ok) return granted;
  const { sent, result } = await sendProbe(
    deps,
    request,
    admitted.value,
    granted.value,
    deadline,
  );
  const reconciliation = await settleReservation(
    deps,
    deadline,
    reserved.value.id,
    sent,
  );
  const report = await settleOnBreaker(
    deps,
    request,
    granted.value.claim,
    result,
    sent,
    deadline,
  );
  if (!report.ok)
    return failed(
      report.failure.code,
      withReconciliation(report.failure, reconciliation),
    );
  return ok(withReconciliation(report.value, reconciliation));
}

/**
 * Settle a probe's result on the breaker under the permit it was sent with. A
 * claim that is no longer the current one, in this coordinator's fence, changes
 * nothing.
 */
export async function settleOnBreaker(
  deps: GovernedDependencies,
  request: Pick<ProbeRequest, "key" | "currentFence">,
  claim: ProbeClaim,
  result: ProbeResult,
  sent: boolean,
  deadline: Deadline,
): Promise<ProbeOutcome<ProbeReport>> {
  const registration = deps.registry.get(request.key);
  if (registration === undefined) return failed("key-unregistered");
  const wait = cleanupWait(deps, deadline);
  const settled = await bounded(
    deps.clock,
    wait.deadline,
    (signal) =>
      deps.store.transact(
        request.key,
        (current: BreakerRecord) => {
          // Match the current coordinator fence again at settlement: a leader that
          // lost authority while the probe was in flight cannot change the breaker.
          if (request.currentFence() !== claim.coordinatorFence)
            return {
              next: null,
              answer: { applied: false, state: current.state },
            };
          // Recheck local interruption, the elapsed lease and time trust in the
          // serialized decision: a settlement that waited past the lease or a
          // stepped wall clock keeps the hold rather than closing it on success.
          const trusted = deps.trust.check().ok;
          const interruptedNow =
            !trusted ||
            deadline.aborted() ||
            (result.kind === "success" && deadline.expired());
          const effective: ProbeResult = interruptedNow
            ? { kind: "cancelled" }
            : result;
          const next = settleProbe(
            current,
            registration,
            momentOf(deps.clock),
            claim,
            effective,
          );
          return {
            next,
            answer: { applied: next !== null, state: (next ?? current).state },
          };
        },
        signal,
      ),
    { invokeExpired: wait.invokeExpired },
  );
  if (settled.kind === "cancelled" || settled.kind === "deadline")
    return failed(interrupted(settled.kind, INTERRUPT));
  if (settled.kind === "threw" || !settled.value.ok)
    return failed("store-unavailable");
  return ok({ sent, ...settled.value.value });
}

type SchedulerFailureCode =
  | "key-unregistered"
  | "cancelled"
  | "deadline-passed"
  | "store-unavailable";

/** What a decision on one key needs. It sends nothing. */
type KeyDependencies = Pick<
  GovernedDependencies,
  "clock" | "registry" | "store"
>;

async function transactKey<Answer>(
  deps: KeyDependencies,
  key: string,
  deadline: Deadline | undefined,
  decide: (
    current: BreakerRecord,
    registration: KeyRegistration,
  ) => { next: BreakerRecord | null; answer: Answer },
): Promise<Outcome<Answer, SchedulerFailureCode>> {
  const registration = deps.registry.get(key);
  if (registration === undefined) return failed("key-unregistered");
  const bound =
    deadline ??
    startDeadline(deps.clock, { allowancesMs: [registration.probeLeaseMs] });
  let dropped = false;
  const done = await bounded(deps.clock, bound, (signal) =>
    deps.store.transact(
      key,
      (current) => {
        const decision = decide(current, registration);
        // A store that ignored the abort may decide after the caller was told
        // the wait ended: that decision writes nothing.
        dropped = signal.aborted || bound.aborted() || bound.expired();
        return dropped ? { ...decision, next: null } : decision;
      },
      signal,
    ),
  );
  if (done.kind === "cancelled" || done.kind === "deadline")
    return failed(interrupted(done.kind, INTERRUPT));
  if (done.kind === "threw" || !done.value.ok)
    return failed("store-unavailable");
  if (dropped) return failed(bound.aborted() ? "cancelled" : "deadline-passed");
  return ok(done.value.value);
}

/** Reopen a key whose probe permit ran out (the scheduler's check on a timed wake). */
export async function expireProbeLease(
  deps: KeyDependencies,
  key: string,
  deadline?: Deadline,
): Promise<Outcome<{ reopened: boolean }, SchedulerFailureCode>> {
  return transactKey(deps, key, deadline, (current, registration) => {
    const next = expireProbe(current, registration, momentOf(deps.clock));
    return { next, answer: { reopened: next !== null } };
  });
}

/** Move a key to a new recovery epoch after a restart or restore. */
export async function recoverKey(
  deps: KeyDependencies,
  key: string,
  recoveryEpoch: number,
  deadline?: Deadline,
): Promise<Outcome<{ advanced: boolean }, SchedulerFailureCode>> {
  return transactKey(deps, key, deadline, (current, registration) => {
    const next = recoverRecord(
      current,
      registration,
      momentOf(deps.clock),
      recoveryEpoch,
    );
    return { next, answer: { advanced: next !== null } };
  });
}

/** Let a new process check a key that an earlier one stopped checking. */
export async function resumeStoppedKey(
  deps: KeyDependencies,
  key: string,
  deadline?: Deadline,
): Promise<Outcome<{ resumed: boolean }, SchedulerFailureCode>> {
  return transactKey(deps, key, deadline, (current, registration) => {
    const next = resumeStopped(current, registration, momentOf(deps.clock));
    return { next, answer: { resumed: next !== null } };
  });
}
