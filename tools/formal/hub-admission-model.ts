import {
  HubVectorsShapeError,
  type Evidence,
  type HubDecision,
  type Operation,
  type HubEvent,
  LOCAL_REFUSALS,
  OPEN_STATES,
  type RefusalCode,
  type ReservationState,
  type ReservationSummary,
  type SettledState,
  type SettlementEvidence,
  type StateSummary,
  TERMINAL_STATES,
} from "./hub-admission-types.ts";

// ---------------------------------------------------------------------------
// The recorded transition. Rebuilds the authority facts and reservations from
// the events alone, then gives the decision and next state the model defines.

function isOpen(state: ReservationState): boolean {
  return OPEN_STATES.has(state);
}
function isSettled(state: ReservationState): boolean {
  return TERMINAL_STATES.has(state);
}

type OutcomeKey =
  | "confirmedApplied"
  | "definiteRefusal"
  | "absentByBurn"
  | "absentByFence"
  | "absentByDestination"
  | "operatorApplied"
  | "operatorAbsent";

const OUTCOMES: Record<
  OutcomeKey,
  { state: SettledState; evidence: SettlementEvidence }
> = {
  confirmedApplied: {
    state: "confirmed-applied",
    evidence: "confirmed-applied",
  },
  definiteRefusal: { state: "definite-refusal", evidence: "definite-refusal" },
  absentByBurn: {
    state: "confirmed-absent",
    evidence: "local-burn-attestation",
  },
  absentByFence: { state: "confirmed-absent", evidence: "runtime-fence" },
  absentByDestination: {
    state: "confirmed-absent",
    evidence: "destination-fenced-guarantee",
  },
  operatorApplied: {
    state: "operator-resolved",
    evidence: "applied-evidence",
  },
  operatorAbsent: {
    state: "operator-resolved",
    evidence: "sender-and-destination-exclusion",
  },
};

interface ModelHost {
  host: number;
  enabledRevision: number | null;
  issuedRevision: number;
  incarnation: number;
}

interface ModelLease {
  id: number;
  attempt: number;
  host: number;
  incarnation: number;
  grantRevision: number;
}

type ModelReservation = ReservationSummary;

export interface ModelState {
  hosts: ModelHost[];
  quarantine: boolean;
  lease: ModelLease | null;
  reservations: ModelReservation[];
  nextLease: number;
}

export function fromSummary(summary: StateSummary): ModelState {
  let nextLease = 0;
  if (summary.lease !== null)
    nextLease = Math.max(nextLease, summary.lease.id + 1);
  for (const r of summary.reservations)
    nextLease = Math.max(nextLease, r.lease + 1);
  return {
    hosts: summary.hosts.map((h) => ({ ...h })),
    quarantine: summary.quarantine,
    lease: summary.lease === null ? null : { ...summary.lease },
    reservations: summary.reservations.map((r) => ({ ...r })),
    nextLease,
  };
}

export function toSummary(m: ModelState): StateSummary {
  return {
    hosts: m.hosts.map((h) => ({ ...h })),
    quarantine: m.quarantine,
    lease: m.lease === null ? null : { ...m.lease },
    reservations: m.reservations.map((r) => ({ ...r })),
  };
}

function cloneModel(m: ModelState): ModelState {
  return { ...toSummary(m), nextLease: m.nextLease };
}

function modelHost(m: ModelState, h: number): ModelHost {
  let found = m.hosts.find((x) => x.host === h);
  if (found === undefined) {
    found = {
      host: h,
      enabledRevision: 1,
      issuedRevision: 1,
      incarnation: 1,
    };
    m.hosts.push(found);
    m.hosts.sort((a, b) => a.host - b.host);
  }
  return found;
}

function enabledRevision(m: ModelState, h: number): number | null {
  return modelHost(m, h).enabledRevision;
}

function noOpenModel(m: ModelState): boolean {
  return m.reservations.every((r) => !isOpen(r.state));
}

function holdsExclusivityModel(m: ModelState, r: ModelReservation): boolean {
  if (isOpen(r.state)) return true;
  return (
    r.state === "reserved" &&
    m.lease !== null &&
    m.lease.id === r.lease &&
    m.lease.attempt === r.attempt
  );
}

export function noHeldModel(m: ModelState): boolean {
  return m.reservations.every((r) => !holdsExclusivityModel(m, r));
}

function restoreReadyModel(m: ModelState): boolean {
  return m.reservations.every(
    (r) =>
      isSettled(r.state) || r.state === "abandoned" || r.state === "escalated",
  );
}

function refused(code: RefusalCode): HubDecision {
  return { kind: "refused", code, catalogCode: !LOCAL_REFUSALS.has(code) };
}

function settleModel(r: ModelReservation, o: OutcomeKey): HubDecision {
  const outcome = OUTCOMES[o];
  r.state = outcome.state;
  r.evidence = outcome.evidence;
  r.ready = false;
  r.replyRight = false;
  return { kind: "settled", state: outcome.state, evidence: outcome.evidence };
}

type ProofOutcome = (r: ModelReservation) => OutcomeKey | null;

const PROOF_OUTCOMES: Record<Evidence, ProofOutcome> = {
  "confirmed-applied": (r) =>
    r.effectKind === "external-write" &&
    r.journal === "handoff-started" &&
    (r.state === "possibly-sent" || r.state === "escalated")
      ? "confirmedApplied"
      : null,
  "definite-refusal": (r) =>
    r.journal === "handoff-started" &&
    r.launches === 0 &&
    (r.state === "possibly-sent" || r.state === "possibly-started")
      ? "definiteRefusal"
      : null,
  "launch-started": () => null,
  "launch-exited": (r) =>
    r.effectKind === "launch" &&
    r.journal === "handoff-started" &&
    r.state === "running" &&
    r.launches > 0
      ? "confirmedApplied"
      : null,
  "local-burn-attestation": (r) =>
    r.journal === "burned-unused" ? "absentByBurn" : null,
  "runtime-fence": (r) =>
    r.effectKind === "launch" && r.fenced && r.launches === 0
      ? "absentByFence"
      : null,
  "destination-fenced-guarantee": (r) =>
    r.effectKind === "external-write" &&
    r.destinationExcluded &&
    r.authoritativeAbsent
      ? "absentByDestination"
      : null,
  "bare-absence-read": () => null,
  "operator-resolved": () => null,
};

function reconcileWithModel(
  r: ModelReservation,
  evidence: Evidence,
): HubDecision {
  const outcome = PROOF_OUTCOMES[evidence](r);
  if (outcome === null) return refused("reconciliation-proof-invalid");
  return settleModel(r, outcome);
}

export interface Transition {
  model: ModelState;
  decision: HubDecision;
}

type Handler = (m: ModelState, ev: HubEvent) => HubDecision;

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null)
    throw new HubVectorsShapeError("hub-admission event field missing");
  return value;
}

function handlerGrantRevoke(m: ModelState, ev: HubEvent): HubDecision {
  const h = required(ev.host);
  modelHost(m, h).enabledRevision = null;
  if (m.lease !== null && m.lease.host === h) m.lease = null;
  return { kind: "ack" };
}

function handlerGrantIssue(m: ModelState, ev: HubEvent): HubDecision {
  if (m.quarantine) return refused("quarantine-active");
  const h = modelHost(m, required(ev.host));
  h.issuedRevision += 1;
  h.enabledRevision = h.issuedRevision;
  return { kind: "ack" };
}

function handlerHostHello(m: ModelState, ev: HubEvent): HubDecision {
  modelHost(m, required(ev.host)).incarnation += 1;
  return { kind: "ack" };
}

function handlerRestoreFence(m: ModelState): HubDecision {
  m.quarantine = true;
  return { kind: "ack" };
}

function handlerRestoreOpen(m: ModelState): HubDecision {
  if (!restoreReadyModel(m)) return refused("recovery-paused");
  m.quarantine = false;
  return { kind: "ack" };
}

function handlerClaim(m: ModelState, ev: HubEvent): HubDecision {
  const h = required(ev.host);
  const rev = required(ev.grantRevision);
  if (m.quarantine) return refused("quarantine-active");
  if (enabledRevision(m, h) !== rev) return refused("grant-stale");
  if (m.lease !== null || !noHeldModel(m)) return refused("exclusivity-held");
  m.lease = {
    id: m.nextLease,
    attempt: required(ev.attempt),
    host: h,
    incarnation: modelHost(m, h).incarnation,
    grantRevision: rev,
  };
  m.nextLease += 1;
  return { kind: "claimed" };
}

function handlerRenew(m: ModelState, ev: HubEvent): HubDecision {
  const l = m.lease;
  if (l === null) return refused("lease-lost");
  if (l.id !== ev.leaseId || l.attempt !== ev.attempt || l.host !== ev.host)
    return refused("lease-lost");
  if (m.quarantine) return refused("quarantine-active");
  const current = modelHost(m, l.host).incarnation;
  if (l.incarnation !== current || ev.incarnation !== current)
    return refused("incarnation-fenced");
  if (modelHost(m, l.host).enabledRevision !== l.grantRevision)
    return refused("grant-stale");
  return { kind: "renewed" };
}

function handlerRelease(m: ModelState, ev: HubEvent): HubDecision {
  const l = m.lease;
  if (l === null) return refused("not-found");
  if (l.id !== ev.leaseId || l.host !== ev.host) return refused("not-found");
  const current = modelHost(m, l.host).incarnation;
  if (l.incarnation !== current || ev.incarnation !== current)
    return refused("incarnation-fenced");
  const held = !noOpenModel(m);
  m.lease = null;
  return { kind: "released", exclusivityStillHeld: held };
}

function handlerExpire(m: ModelState): HubDecision {
  const held = !noOpenModel(m);
  m.lease = null;
  return { kind: "released", exclusivityStillHeld: held };
}

function newReservation(
  r: number,
  ev: HubEvent,
  l: ModelLease,
): ReservationSummary {
  return {
    id: r,
    attempt: required(ev.attempt),
    host: required(ev.host),
    grantRevision: required(ev.grantRevision),
    incarnation: l.incarnation,
    lease: l.id,
    effectKind: required(ev.effectKind),
    state: "reserved",
    evidence: null,
    invocation: null,
    auditOk: false,
    replyRight: false,
    ready: false,
    dead: false,
    receiptsIssued: 0,
    receiptInFlight: false,
    journal: "undecided",
    fenced: false,
    senderExcluded: false,
    destinationExcluded: false,
    authoritativeAbsent: false,
    authoritativeApplied: false,
    handoffs: 0,
    launches: 0,
  };
}

function handlerReserve(m: ModelState, ev: HubEvent): HubDecision {
  const l = m.lease;
  if (l === null) return refused("lease-lost");
  if (m.quarantine) return refused("quarantine-active");
  const h = required(ev.host);
  if (l.attempt !== ev.attempt || l.host !== h) return refused("lease-lost");
  if (l.incarnation !== modelHost(m, h).incarnation)
    return refused("incarnation-fenced");
  if (modelHost(m, h).enabledRevision !== ev.grantRevision)
    return refused("grant-stale");
  if (modelHost(m, l.host).enabledRevision !== l.grantRevision)
    return refused("grant-stale");
  if (!noHeldModel(m)) return refused("exclusivity-held");
  const r = m.reservations.length;
  m.reservations.push(newReservation(r, ev, l));
  return { kind: "reserved", reservation: r };
}

function consumeGate(m: ModelState, res: ModelReservation): RefusalCode | null {
  if (m.quarantine) return "quarantine-active";
  const host = modelHost(m, res.host);
  if (res.incarnation !== host.incarnation) return "incarnation-fenced";
  if (host.enabledRevision !== res.grantRevision) return "grant-stale";
  const l = m.lease;
  if (l === null) return "lease-lost";
  if (l.id !== res.lease || l.attempt !== res.attempt) return "lease-lost";
  if (modelHost(m, l.host).enabledRevision !== l.grantRevision)
    return "grant-stale";
  if (!noOpenModel(m)) return "exclusivity-held";
  return null;
}

function consumeAudited(
  m: ModelState,
  host: ModelHost,
  res: ModelReservation,
  l: ModelLease,
): boolean {
  return (
    host.enabledRevision === res.grantRevision &&
    res.incarnation === host.incarnation &&
    !m.quarantine &&
    l.id === res.lease &&
    modelHost(m, l.host).enabledRevision === l.grantRevision
  );
}

function handlerConsume(m: ModelState, ev: HubEvent): HubDecision {
  const r = required(ev.reservation);
  const inv = required(ev.invocation);
  const res = m.reservations[r];
  if (res === undefined || res.state === "free")
    return refused("invalid-request");
  if (res.state === "abandoned") return refused("lease-lost");
  if (res.state !== "reserved") return refused("already-consumed");
  const gate = consumeGate(m, res);
  if (gate !== null) return refused(gate);
  const host = modelHost(m, res.host);
  const l = required(m.lease);
  res.state =
    res.effectKind === "launch" ? "possibly-started" : "possibly-sent";
  res.invocation = inv;
  res.replyRight = true;
  res.auditOk = consumeAudited(m, host, res, l);
  return { kind: "admitted", invocation: inv };
}

function handlerReply(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || !res.replyRight) return refused("no-reply-right");
  res.replyRight = false;
  res.receiptInFlight = true;
  res.receiptsIssued += 1;
  return { kind: "receipt-issued" };
}

function handlerLoseReply(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res !== undefined) res.receiptInFlight = false;
  return { kind: "ack" };
}

function handlerHubCrash(m: ModelState): HubDecision {
  for (const res of m.reservations) res.replyRight = false;
  return { kind: "ack" };
}

function handlerRecover(): HubDecision {
  return { kind: "ack" };
}

function handoffAllowed(res: ModelReservation): boolean {
  return (
    res.receiptInFlight &&
    !res.dead &&
    res.journal === "undecided" &&
    !res.fenced &&
    !res.senderExcluded &&
    (res.state === "possibly-sent" || res.state === "possibly-started")
  );
}

function handlerRecordHandoff(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || !handoffAllowed(res))
    return refused("receipt-unusable");
  res.journal = "handoff-started";
  res.ready = true;
  res.handoffs += 1;
  return { kind: "handoff-started" };
}

function handlerBurn(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (
    res === undefined ||
    res.journal !== "undecided" ||
    res.invocation !== ev.invocation
  )
    return refused("handoff-already-decided");
  res.journal = "burned-unused";
  res.ready = false;
  return { kind: "burned-unused" };
}

function handlerHostCrash(m: ModelState, ev: HubEvent): HubDecision {
  const h = required(ev.host);
  for (const res of m.reservations) {
    if (res.host !== h) continue;
    res.dead = true;
    res.receiptInFlight = false;
    res.ready = false;
  }
  return { kind: "ack" };
}

function launchAllowed(res: ModelReservation): boolean {
  return (
    res.effectKind === "launch" &&
    res.state === "possibly-started" &&
    res.ready &&
    !res.fenced &&
    !res.senderExcluded
  );
}

function handlerLaunch(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res !== undefined && launchAllowed(res)) {
    res.ready = false;
    res.launches += 1;
    return { kind: "launched" };
  }
  if (res !== undefined && res.effectKind !== "launch")
    return refused("no-invocation");
  return refused("no-continuation");
}

function handlerRuntimeFence(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || res.invocation !== ev.invocation)
    return refused("no-invocation");
  if (res.effectKind !== "launch") return refused("invalid-request");
  res.fenced = true;
  res.ready = false;
  return { kind: "ack" };
}

function handlerSenderExclude(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || res.invocation !== ev.invocation)
    return refused("no-invocation");
  res.senderExcluded = true;
  res.ready = false;
  return { kind: "ack" };
}

function handlerDestinationExclude(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || res.invocation !== ev.invocation)
    return refused("no-invocation");
  res.destinationExcluded = true;
  return { kind: "ack" };
}

function handlerConfirmAuthoritativeAbsent(
  m: ModelState,
  ev: HubEvent,
): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || res.invocation !== ev.invocation)
    return refused("no-invocation");
  if (res.effectKind !== "external-write" || res.launches > 0)
    return refused("reconciliation-proof-invalid");
  res.authoritativeAbsent = true;
  return { kind: "ack" };
}

function handlerConfirmAuthoritativeApplied(
  m: ModelState,
  ev: HubEvent,
): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined || res.invocation !== ev.invocation)
    return refused("no-invocation");
  res.authoritativeApplied = true;
  return { kind: "ack" };
}

/** The proofs that still settle an escalated effect. */
const SETTLES_ESCALATED: ReadonlySet<Evidence> = new Set([
  "confirmed-applied",
  "runtime-fence",
]);

function handlerReconcile(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (ev.evidence === "operator-resolved") return refused("invalid-request");
  if (
    res === undefined ||
    (res.state !== "possibly-started" &&
      res.state !== "possibly-sent" &&
      res.state !== "running" &&
      !(
        res.state === "escalated" &&
        SETTLES_ESCALATED.has(required(ev.evidence))
      ))
  )
    return refused("reconciliation-proof-invalid");
  if (res.invocation !== ev.invocation || res.attempt !== ev.attempt)
    return refused("reconciliation-proof-invalid");
  if (ev.evidence === "launch-started") {
    if (
      res.effectKind === "launch" &&
      res.journal === "handoff-started" &&
      res.state === "possibly-started" &&
      res.launches > 0
    ) {
      res.state = "running";
      return { kind: "launch-started" };
    }
    return refused("reconciliation-proof-invalid");
  }
  return reconcileWithModel(res, required(ev.evidence));
}

function handlerEscalate(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined) return refused("not-found");
  if (
    res.state !== "possibly-started" &&
    res.state !== "possibly-sent" &&
    res.state !== "running"
  )
    return refused("invalid-request");
  if (res.invocation !== ev.invocation) return refused("not-found");
  res.state = "escalated";
  return { kind: "escalated" };
}

function handlerAbandon(m: ModelState, ev: HubEvent): HubDecision {
  const res = m.reservations[required(ev.reservation)];
  if (res === undefined) return refused("not-found");
  if (res.state === "reserved") {
    res.state = "abandoned";
    return { kind: "abandoned" };
  }
  if (res.state === "abandoned") return { kind: "abandoned" };
  if (res.state === "free") return refused("not-found");
  return refused("already-consumed");
}

function handlerAdminResolve(m: ModelState, ev: HubEvent): HubDecision {
  const r = required(ev.reservation);
  const res = m.reservations[r];
  if (res === undefined) return refused("not-found");
  if (res.state !== "escalated") return refused("invalid-request");
  if (ev.decision === "applied") {
    if (res.authoritativeApplied && res.journal === "handoff-started")
      return settleModel(res, "operatorApplied");
    return refused("reconciliation-proof-invalid");
  }
  if (
    res.effectKind === "external-write" &&
    res.launches === 0 &&
    res.senderExcluded &&
    res.destinationExcluded &&
    res.authoritativeAbsent
  )
    return settleModel(res, "operatorAbsent");
  return refused("reconciliation-proof-invalid");
}

const HANDLERS: Record<Operation, Handler> = {
  "grant.revoke": handlerGrantRevoke,
  "grant.issue": handlerGrantIssue,
  "host.hello": handlerHostHello,
  "restore.fence": handlerRestoreFence,
  "restore.open": handlerRestoreOpen,
  "work.claim": handlerClaim,
  "lease.renew": handlerRenew,
  "lease.release": handlerRelease,
  "lease.expire": handlerExpire,
  "effect.reserve": handlerReserve,
  "effect.consume": handlerConsume,
  "effect.admitted": handlerReply,
  "network.lose-reply": handlerLoseReply,
  "hub.crash": handlerHubCrash,
  "hub.recover": handlerRecover,
  "host.record-handoff": handlerRecordHandoff,
  "host.burn-unused": handlerBurn,
  "host.crash": handlerHostCrash,
  "host.launch": handlerLaunch,
  "host.runtime-fence": handlerRuntimeFence,
  "hub.verify-sender-exclusion": handlerSenderExclude,
  "hub.verify-destination-exclusion": handlerDestinationExclude,
  "hub.confirm-authoritative-absent": handlerConfirmAuthoritativeAbsent,
  "hub.confirm-authoritative-applied": handlerConfirmAuthoritativeApplied,
  "effect.reconcile": handlerReconcile,
  "effect.escalate": handlerEscalate,
  "effect.abandon": handlerAbandon,
  "admin.effect.resolve": handlerAdminResolve,
};

/** The decision and next state the real model defines for one event. */
export function applyStep(prev: ModelState, ev: HubEvent): Transition {
  const m = cloneModel(prev);
  return { model: m, decision: HANDLERS[ev.op](m, ev) };
}
