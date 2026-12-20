// How the real SQLite storage answers each operation of the model: which ones
// it answers, which are owed, the refusal codes it words differently, the steps
// where it must refuse what the model accepts, the fields it does not store and
// the records it keeps another way. Every condition reads the model, never
// storage's answer.

import type { HubEvent, StateSummary } from "../hub-admission-types.ts";
import { type AliasTable, unknownReservation } from "./aliases.ts";
import type { ReplayStep } from "./cases.ts";
import type { FieldGap, Projection } from "./fields.ts";
import type { Boundary, OperationTable, Owed } from "./subject.ts";

const OWED_RESERVATION = 3560;
const OWED_LEASES = 3559;
const OWED_SESSIONS = 3532;
const OWED_RESTORE = 3534;

const owed = (issue: number, reason: string) =>
  ({ mode: "owed", issue, reason }) as const;

/** How storage handles each operation of the model. */
export const STORAGE_OPERATIONS = {
  // The directory and the work partition each append a grant change.
  "grant.revoke": { mode: "answered", appends: 2 },
  "grant.issue": { mode: "answered", appends: 2 },
  "host.hello": owed(
    OWED_SESSIONS,
    "host sessions and incarnations have no storage operation",
  ),
  "restore.fence": owed(
    OWED_RESTORE,
    "the restore fence has no storage operation",
  ),
  "restore.open": owed(
    OWED_RESTORE,
    "opening after a restore has no storage operation",
  ),
  "work.claim": { mode: "answered" },
  "lease.renew": owed(OWED_LEASES, "lease renewal has no storage operation"),
  "lease.release": owed(OWED_LEASES, "lease release has no storage operation"),
  "lease.expire": { mode: "driven" },
  "effect.reserve": { mode: "answered" },
  "effect.consume": { mode: "answered" },
  "effect.admitted": { mode: "answered" },
  "network.lose-reply": { mode: "driven" },
  "hub.crash": { mode: "driven" },
  "hub.recover": { mode: "driven" },
  "host.record-handoff": { mode: "driven" },
  "host.burn-unused": { mode: "driven" },
  "host.crash": { mode: "driven" },
  "host.launch": { mode: "driven" },
  "host.runtime-fence": owed(
    OWED_RESERVATION,
    "runtime-fence evidence has no storage operation",
  ),
  "hub.verify-sender-exclusion": owed(
    OWED_RESERVATION,
    "external-write exclusion checks have no storage operation",
  ),
  "hub.verify-destination-exclusion": owed(
    OWED_RESERVATION,
    "external-write exclusion checks have no storage operation",
  ),
  "hub.confirm-authoritative-absent": owed(
    OWED_RESERVATION,
    "authoritative reads have no storage operation",
  ),
  "hub.confirm-authoritative-applied": owed(
    OWED_RESERVATION,
    "authoritative reads have no storage operation",
  ),
  "effect.reconcile": { mode: "answered" },
  "effect.escalate": { mode: "answered" },
  "effect.abandon": owed(
    OWED_RESERVATION,
    "abandoning a reservation has no storage operation",
  ),
  "admin.effect.resolve": owed(
    OWED_RESERVATION,
    "storage answers operator resolution from the operator's proof fields without verifying them; the admission replay has no verified operator evidence to supply, and the host-revocation stage exercises the storage operation",
  ),
} as const satisfies OperationTable;

/** The evidence names an attempt other than the reservation's own. */
const namesAnotherAttempt = (previous: StateSummary, event: HubEvent) => {
  const res = previous.reservations[event.reservation ?? -1];
  return res !== undefined && res.attempt !== event.attempt;
};

const UNCERTAIN = new Set(["possibly-started", "possibly-sent", "running"]);

/** The event names an effect that was admitted and has escalated or settled. */
const noLongerUncertain = (previous: StateSummary, event: HubEvent) => {
  const res = previous.reservations[event.reservation ?? -1];
  return (
    res !== undefined && res.invocation !== null && !UNCERTAIN.has(res.state)
  );
};

/** Storage refusal codes read as the model's, one table per operation. */
export const STORAGE_ALIASES: AliasTable = {
  "work.claim": [
    {
      from: "exclusive-target-conflict",
      to: "exclusivity-held",
      reason:
        "the target is held by an earlier attempt, as the model's exclusivity",
    },
  ],
  "effect.reserve": [
    {
      from: "exclusive-target-conflict",
      to: "exclusivity-held",
      reason:
        "the target is already held by a reservation, as the model's exclusivity",
    },
    {
      from: "grant-stale",
      to: "lease-lost",
      when: (previous) => previous.lease === null,
      reason:
        "the model ends a lease when its grant is revoked; storage keeps the attempt and fences it by grant revision",
    },
  ],
  "effect.consume": [
    {
      from: "reservation-expired",
      to: "lease-lost",
      reason:
        "a reservation never outlives its lease, so a lapse past it is the lease ending",
    },
    {
      from: "grant-stale",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "storage checks the grant before it looks a reservation up; the model checks that the reservation exists first",
    },
    {
      from: "lease-lost",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "storage binds a reservation to its host and attempt, so one it cannot bind reads as a lost lease",
    },
  ],
  "effect.admitted": [
    {
      from: "duplicate-operation",
      to: "no-reply-right",
      reason:
        "a receipt is signed once; a spent or lost one has no right to a reply",
    },
  ],
  "effect.reconcile": [
    {
      from: "lease-lost",
      to: "reconciliation-proof-invalid",
      when: namesAnotherAttempt,
      reason:
        "storage finds the effect by its work, attempt, host and invocation before it reads the proof, so another attempt names no effect; the model reads the wrong attempt as a proof that does not match",
    },
  ],
  "effect.escalate": [
    {
      from: "lease-lost",
      to: "invalid-request",
      when: noLongerUncertain,
      reason:
        "storage escalates only an effect that is still uncertain, and answers one already escalated or settled with the code it gives an effect it cannot find",
    },
  ],
};

const STORAGE_EVIDENCE = new Set([
  "local-burn-attestation",
  "bare-absence-read",
]);

/** A refused step does nothing outside the served state. */
const NO_EFFECTS = {
  logAppends: 0,
  receipts: 0,
  handoffs: 0,
  launches: 0,
};

/** Whether the model's state before a step leaves a receipt that storage
    would refuse to sign: the grant it was issued under or its lease ended. */
function withheldReceipt(step: ReplayStep, previous: StateSummary) {
  if (
    step.event.op !== "effect.admitted" ||
    step.decision.kind !== "receipt-issued"
  )
    return undefined;
  const res = previous.reservations[step.event.reservation ?? -1];
  if (!res) return undefined;
  const host = previous.hosts.find((h) => h.host === res.host);
  const grantEnded = host?.enabledRevision !== res.grantRevision;
  const leaseEnded = previous.lease === null || previous.lease.id !== res.lease;
  if (!grantEnded && !leaseEnded) return undefined;
  const code = grantEnded ? "grant-stale" : "invalid-input";
  return {
    name: "receipt withheld",
    expected: { decision: { kind: "withheld", code }, effects: NO_EFFECTS },
  } satisfies Boundary;
}

/** Whether the model accepts a settlement or an escalation from a host whose
    grant is revoked. Storage checks the grant on both, and a revoked host has
    none to present. The protocol catalog does not list that refusal, so #3560
    decides which side changes; this pins what storage does now. */
function refusedSettlement(step: ReplayStep, previous: StateSummary) {
  const { event, decision } = step;
  if (event.op !== "effect.reconcile" && event.op !== "effect.escalate")
    return undefined;
  if (decision.kind === "refused") return undefined;
  const res = previous.reservations[event.reservation ?? -1];
  const host = previous.hosts.find((h) => h.host === res?.host);
  if (host === undefined || host.enabledRevision !== null) return undefined;
  return {
    name: "settlement refused after revocation",
    expected: {
      decision: { kind: "refused", code: "grant-stale" },
      effects: NO_EFFECTS,
    },
  } satisfies Boundary;
}

/** Where storage must refuse a step the model accepts. */
export const storageBoundary = (step: ReplayStep, previous: StateSummary) =>
  withheldReceipt(step, previous) ?? refusedSettlement(step, previous);

/** The model grants this claim after an earlier one. It allocates lease
    identifiers in order from 0 and never reuses one, so a granted lease with a
    later identifier follows an earlier granted claim. */
const followsEarlierClaim = ({ event, decision, state }: ReplayStep) =>
  event.op === "work.claim" &&
  decision.kind === "claimed" &&
  (state.lease?.id ?? 0) > 0;

export function storageOwed(step: ReplayStep): Owed | undefined {
  const { event } = step;
  if (followsEarlierClaim(step))
    return {
      issue: OWED_LEASES,
      reason:
        "the model grants a claim after an earlier attempt ended; storage has no operation that ends an attempt",
    };
  if (
    event.op === "effect.reconcile" &&
    !STORAGE_EVIDENCE.has(event.evidence ?? "")
  )
    return {
      issue: OWED_RESERVATION,
      reason: `${event.evidence} evidence has no storage operation`,
    };
  return undefined;
}

/** Fields of the model storage does not keep. */
export const STORAGE_GAPS: readonly FieldGap[] = [
  {
    facet: "decision",
    field: "evidence",
    reason: "storage answers a settlement with its state, not its evidence",
  },
  {
    facet: "durable",
    field: "reservations.evidence",
    reason:
      "storage records that an effect settled, not which kind of evidence settled it",
  },
];

/** Records storage keeps another way than the model. */
export const STORAGE_PROJECTIONS: readonly Projection[] = [
  {
    facets: ["state", "durable"],
    field: "attempt",
    reason:
      "storage numbers attempts within a work order; the replay opens one work order for each of the model's attempts, so the work order names the attempt",
  },
  {
    facets: ["state", "durable"],
    field: "lease",
    reason:
      "the model ends a lease when its host's grant is revoked; storage keeps the attempt open and fences it by grant revision, so an open attempt whose host was revoked after the claim reads as no lease",
  },
  {
    facets: ["durable"],
    field: "reservations.grantRevision",
    reason:
      "storage keeps the revision on the attempt the reservation was made under, not on the reservation",
  },
  {
    facets: ["durable"],
    field: "reservations.effectKind",
    reason: "a comment on a pull request stands for the model's external write",
  },
];
