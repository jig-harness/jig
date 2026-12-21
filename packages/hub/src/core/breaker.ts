// Scope: the circuit breaker's records and its pure transitions (design/hub-resilience.md,
// "One permit per probe"). Each function takes the record read under the writer,
// the moment (the wall time and the one random draw, taken lazily) and returns the
// record to write; a storage adapter applies it serialized and numbers the revision.
// Nothing here sends, reads a clock or waits.
import {
  type Backoff,
  type BackoffFailureCode,
  type TrustedFloor,
  chooseBackoff,
} from "./backoff.ts";
import type { KeyRegistration } from "./breaker-registry.ts";
import { FAR_AHEAD_MS } from "./outbound-budget.ts";
import type { Outcome } from "./outcome.ts";

export type BreakerState = "closed" | "open" | "half-open" | "operator";

/** The failure class a hold keeps, as the Health contract names it. */
export type HoldCause = "unreachable" | "server-fault";

/** The single permit a probe holds while half-open. */
export interface ProbeLease {
  readonly owner: string;
  readonly coordinatorFence: number;
  readonly expiresAtMs: number;
}

export interface BreakerRecord {
  readonly key: string;
  /** Numbered by the store on every write. */
  readonly revision: number;
  /** Advanced on restore. A probe generation is never reused inside it, and never wraps. */
  readonly recoveryEpoch: number;
  readonly state: BreakerState;
  readonly cause: HoldCause | null;
  /** When the hold first opened; kept across reopenings. */
  readonly heldSinceAtMs: number | null;
  /** Consecutive exhausted remote failures, for the backoff. */
  readonly failures: number;
  /** The due time of the next probe: the hold's trusted floor. */
  readonly nextProbeAtMs: number | null;
  /** Advanced per key on every probe grant, never reset. */
  readonly probeGeneration: number;
  readonly probe: ProbeLease | null;
}

/** The decision-time inputs of a transition. `sample` is read only when a delay is chosen. */
export interface Moment {
  readonly nowMs: number;
  readonly sample: () => number;
}

export function initialRecord(
  key: string,
  recoveryEpoch: number,
): BreakerRecord {
  return {
    key,
    revision: 0,
    recoveryEpoch,
    state: "closed",
    cause: null,
    heldSinceAtMs: null,
    failures: 0,
    nextProbeAtMs: null,
    probeGeneration: 0,
    probe: null,
  };
}

/** What an ordinary call is told while a key is held. */
export interface HeldRefusal {
  readonly cause: HoldCause;
  /** The wait in milliseconds when it is known. */
  readonly waitMs: number | null;
}

/** The refusal for an ordinary call, or null while the key is closed. Never counts the refusal. */
export function heldRefusal(
  record: BreakerRecord,
  nowMs: number,
): HeldRefusal | null {
  if (record.state === "closed") return null;
  const cause = record.cause ?? "unreachable";
  const until =
    record.state === "open"
      ? record.nextProbeAtMs
      : record.state === "half-open"
        ? (record.probe?.expiresAtMs ?? null)
        : null;
  return { cause, waitMs: until === null ? null : Math.max(0, until - nowMs) };
}

function toOperator(
  record: BreakerRecord,
  cause: HoldCause,
  moment: Moment,
  failures: number,
): BreakerRecord {
  return {
    ...record,
    state: "operator",
    cause,
    heldSinceAtMs: record.heldSinceAtMs ?? moment.nowMs,
    failures,
    nextProbeAtMs: null,
    probe: null,
  };
}

/** Hold the key open with a delay drawn once, or for an operator when none can be trusted. */
function hold(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
  input: {
    cause: HoldCause;
    failures: number;
    floors: readonly TrustedFloor[];
  },
): BreakerRecord {
  if (!registration.safeCheck)
    return toOperator(record, input.cause, moment, input.failures);
  const backoff: Outcome<Backoff, BackoffFailureCode> = chooseBackoff({
    policy: registration.backoff,
    failures: input.failures,
    sample: moment.sample(),
    nowMs: moment.nowMs,
    floors: input.floors,
  });
  if (!backoff.ok)
    return toOperator(record, input.cause, moment, input.failures);
  return {
    ...record,
    state: "open",
    cause: input.cause,
    heldSinceAtMs: record.heldSinceAtMs ?? moment.nowMs,
    failures: input.failures,
    nextProbeAtMs: backoff.value.dueAtMs,
    probe: null,
  };
}

/**
 * An ordinary call ended in an exhausted remote `unreachable` or `server-fault`.
 * Opens the hold only when the record is still the closed revision the call was
 * admitted under; a late result from an earlier revision changes nothing (null).
 */
export function openOnExhaustedFailure(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
  failure: {
    cause: HoldCause;
    admittedRevision: number;
    floors: readonly TrustedFloor[];
  },
): BreakerRecord | null {
  if (record.state !== "closed" || record.revision !== failure.admittedRevision)
    return null;
  return hold(record, registration, moment, {
    cause: failure.cause,
    failures: 1,
    floors: failure.floors,
  });
}

/** The identity a probe settles under. */
export interface ProbeClaim {
  readonly key: string;
  readonly recoveryEpoch: number;
  readonly probeGeneration: number;
  readonly owner: string;
  readonly coordinatorFence: number;
}

export type GrantRefusal =
  | "probe-not-open"
  | "probe-not-due"
  | "probe-generation-exhausted";

export type ProbeGrant =
  | { granted: true; record: BreakerRecord; claim: ProbeClaim }
  | { granted: false; refusal: GrantRefusal; record: BreakerRecord | null };

/**
 * Hand out the one permit of a due, open key: advance the per-key generation and
 * enter half-open with one owner, its fence and a bounded expiry. A refusal keeps
 * the hold. Authority, time trust and budget are the caller's checks.
 */
export function grantProbe(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
  holder: { owner: string; coordinatorFence: number },
): ProbeGrant {
  if (record.state !== "open")
    return { granted: false, refusal: "probe-not-open", record: null };
  if (record.nextProbeAtMs === null || moment.nowMs < record.nextProbeAtMs)
    return { granted: false, refusal: "probe-not-due", record: null };
  if (record.probeGeneration >= Number.MAX_SAFE_INTEGER)
    return {
      granted: false,
      refusal: "probe-generation-exhausted",
      record: toOperator(
        record,
        record.cause ?? "unreachable",
        moment,
        record.failures,
      ),
    };
  const probeGeneration = record.probeGeneration + 1;
  const probe: ProbeLease = {
    owner: holder.owner,
    coordinatorFence: holder.coordinatorFence,
    expiresAtMs: moment.nowMs + registration.probeLeaseMs,
  };
  return {
    granted: true,
    record: { ...record, state: "half-open", probeGeneration, probe },
    claim: {
      key: record.key,
      recoveryEpoch: record.recoveryEpoch,
      probeGeneration,
      owner: holder.owner,
      coordinatorFence: holder.coordinatorFence,
    },
  };
}

/** What a probe's single read came to. */
export type ProbeResult =
  | { kind: "success" }
  | {
      kind: "remote-failure";
      cause: HoldCause;
      floors: readonly TrustedFloor[];
    }
  | { kind: "cancelled" }
  /** A permanent refusal, an invalid check or a defect: stop automatic probes. */
  | { kind: "stopped" };

/** The trusted due time a hold kept before this probe: a reopening retains it as a floor. */
function retainedFloors(record: BreakerRecord): TrustedFloor[] {
  return record.nextProbeAtMs === null
    ? []
    : [{ atMs: record.nextProbeAtMs, trusted: true }];
}

/** The record to write for a settlement, or null when the claim is stale. */
export function settleProbe(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
  claim: ProbeClaim,
  result: ProbeResult,
): BreakerRecord | null {
  const lease = record.probe;
  const current =
    record.state === "half-open" &&
    lease !== null &&
    record.key === claim.key &&
    record.recoveryEpoch === claim.recoveryEpoch &&
    record.probeGeneration === claim.probeGeneration &&
    lease.owner === claim.owner &&
    lease.coordinatorFence === claim.coordinatorFence &&
    moment.nowMs < lease.expiresAtMs;
  if (!current) return null;
  const cause = record.cause ?? "unreachable";
  switch (result.kind) {
    case "success":
      return {
        ...record,
        state: "closed",
        cause: null,
        heldSinceAtMs: null,
        failures: 0,
        nextProbeAtMs: null,
        probe: null,
      };
    case "remote-failure":
      return hold(record, registration, moment, {
        cause: result.cause,
        failures: record.failures + 1,
        floors: [...retainedFloors(record), ...result.floors],
      });
    case "cancelled":
      return hold(record, registration, moment, {
        cause,
        failures: Math.max(1, record.failures),
        floors: retainedFloors(record),
      });
    case "stopped":
      return toOperator(record, cause, moment, record.failures);
  }
}

/** Reopen a half-open key whose permit ran out, keeping its hold age and backoff. Null when nothing expired. */
export function expireProbe(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
): BreakerRecord | null {
  if (
    record.state !== "half-open" ||
    record.probe === null ||
    moment.nowMs < record.probe.expiresAtMs
  )
    return null;
  return hold(record, registration, moment, {
    cause: record.cause ?? "unreachable",
    failures: Math.max(1, record.failures),
    floors: retainedFloors(record),
  });
}

/** A budget or authority refusal keeps the hold and respects any longer wait. Null when no change. */
export function raiseProbeFloor(
  record: BreakerRecord,
  untilMs: number,
): BreakerRecord | null {
  if (
    record.state !== "open" ||
    record.nextProbeAtMs === null ||
    !Number.isSafeInteger(untilMs) ||
    untilMs <= record.nextProbeAtMs
  )
    return null;
  return { ...record, nextProbeAtMs: untilMs };
}

/**
 * Restart under a new recovery epoch. Every record moves to the epoch; an inherited
 * probe is reopened with a new wait that respects the prior due time and waits out
 * its lease. The generation is kept, so (epoch, generation) is never reused.
 * Null when the epoch does not advance.
 */
export function recoverRecord(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
  recoveryEpoch: number,
): BreakerRecord | null {
  if (
    !Number.isSafeInteger(recoveryEpoch) ||
    recoveryEpoch <= record.recoveryEpoch
  )
    return null;
  const moved = { ...record, recoveryEpoch };
  if (record.state !== "half-open" || record.probe === null) return moved;
  const floors: TrustedFloor[] = [
    { atMs: record.probe.expiresAtMs, trusted: true },
  ];
  if (record.nextProbeAtMs !== null)
    floors.push({ atMs: record.nextProbeAtMs, trusted: true });
  return hold(moved, registration, moment, {
    cause: record.cause ?? "unreachable",
    failures: Math.max(1, record.failures),
    floors,
  });
}

/**
 * Check a key again that an earlier process stopped checking, since a person who
 * corrected the cause starts the hub again, or that it held until a time far ahead,
 * by a clock that was wrong. It waits as after a first failure and keeps its hold
 * age. Null for every other record, and when no check can follow.
 */
export function resumeStopped(
  record: BreakerRecord,
  registration: KeyRegistration,
  moment: Moment,
): BreakerRecord | null {
  const { state, probe, heldSinceAtMs } = record;
  const dueAtMs = Math.max(record.nextProbeAtMs ?? 0, probe?.expiresAtMs ?? 0);
  if (
    (state !== "operator" && dueAtMs <= moment.nowMs + FAR_AHEAD_MS) ||
    record.probeGeneration >= Number.MAX_SAFE_INTEGER
  )
    return null;
  const since = heldSinceAtMs && Math.min(heldSinceAtMs, moment.nowMs);
  const held = { ...record, heldSinceAtMs: since };
  const next = hold(held, registration, moment, {
    cause: record.cause ?? "unreachable",
    failures: 1,
    floors: [],
  });
  return next.state === "open" ? next : null;
}
