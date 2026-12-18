// Types, a runtime guard and independent safety checks for the typed examples
// the Lean hub-admission model emits into formal/vectors/hub-admission.json
// (formal/JigFormal/HubAdmission/). The hosted hub has no implementation yet,
// so nothing here replays against production code: the checks restate the
// model's rules over each recorded step without trusting Lean. They read the
// events, rebuild the authority facts and reservations from them, and compare
// every recorded decision and state summary with the transition those facts
// imply. The model's own audit flag and counters are compared as a cross-check.

/** Every operation a step can name, with its catalog identifier (null for a
    step no hub request carries) and the arguments it records. */
export const EVENT_SHAPES = {
  "grant.revoke": { catalogId: "OP-EFF-07", fields: { host: "number" } },
  "grant.issue": { catalogId: "OP-EFF-07", fields: { host: "number" } },
  "host.hello": { catalogId: "OP-ID-06", fields: { host: "number" } },
  "restore.fence": { catalogId: null, fields: {} },
  "restore.open": { catalogId: null, fields: {} },
  "work.claim": {
    catalogId: "OP-HOST-04",
    fields: { attempt: "number", host: "number", grantRevision: "number" },
  },
  "lease.renew": {
    catalogId: "OP-HOST-05",
    fields: {
      attempt: "number",
      host: "number",
      incarnation: "number",
      leaseId: "number",
    },
  },
  "lease.release": {
    catalogId: "OP-HOST-06",
    fields: { leaseId: "number", host: "number", incarnation: "number" },
  },
  "lease.expire": { catalogId: null, fields: {} },
  "effect.reserve": {
    catalogId: "OP-EFF-01",
    fields: {
      attempt: "number",
      host: "number",
      grantRevision: "number",
      effectKind: "effectKind",
    },
  },
  "effect.consume": {
    catalogId: "OP-EFF-02",
    fields: { reservation: "number", invocation: "number" },
  },
  "effect.admitted": {
    catalogId: "OP-EFF-02",
    fields: { reservation: "number" },
  },
  "network.lose-reply": { catalogId: null, fields: { reservation: "number" } },
  "hub.crash": { catalogId: null, fields: {} },
  "hub.recover": { catalogId: null, fields: {} },
  "host.record-handoff": { catalogId: null, fields: { reservation: "number" } },
  "host.burn-unused": {
    catalogId: null,
    fields: { reservation: "number", invocation: "number" },
  },
  "host.crash": { catalogId: null, fields: { host: "number" } },
  "host.launch": { catalogId: null, fields: { reservation: "number" } },
  "host.runtime-fence": {
    catalogId: null,
    fields: { reservation: "number", invocation: "number" },
  },
  "hub.verify-sender-exclusion": {
    catalogId: null,
    fields: { reservation: "number", invocation: "number" },
  },
  "hub.verify-destination-exclusion": {
    catalogId: null,
    fields: { reservation: "number", invocation: "number" },
  },
  "hub.confirm-authoritative-absent": {
    catalogId: null,
    fields: { reservation: "number", invocation: "number" },
  },
  "hub.confirm-authoritative-applied": {
    catalogId: null,
    fields: { reservation: "number", invocation: "number" },
  },
  "effect.reconcile": {
    catalogId: "OP-EFF-04",
    fields: {
      reservation: "number",
      invocation: "number",
      attempt: "number",
      evidence: "evidence",
    },
  },
  "effect.escalate": {
    catalogId: "OP-EFF-09",
    fields: { reservation: "number", invocation: "number" },
  },
  "effect.abandon": {
    catalogId: "OP-EFF-08",
    fields: { reservation: "number" },
  },
  "admin.effect.resolve": {
    catalogId: "OP-EFF-04",
    fields: { reservation: "number", decision: "adminDecision" },
  },
} as const;

export type FieldKind = "number" | "evidence" | "adminDecision" | "effectKind";

export type Operation = keyof typeof EVENT_SHAPES;

export const EVIDENCE = [
  "confirmed-applied",
  "definite-refusal",
  "launch-started",
  "launch-exited",
  "local-burn-attestation",
  "runtime-fence",
  "destination-fenced-guarantee",
  "bare-absence-read",
  "operator-resolved",
] as const;
export type Evidence = (typeof EVIDENCE)[number];

export const EFFECT_KINDS = ["launch", "external-write"] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

export interface HubEvent {
  op: Operation;
  catalogId: string | null;
  host?: number;
  attempt?: number;
  grantRevision?: number;
  leaseId?: number;
  incarnation?: number;
  reservation?: number;
  invocation?: number;
  evidence?: Evidence;
  decision?: "applied" | "absent";
  effectKind?: EffectKind;
}

export const REFUSAL_CODES = [
  "grant-stale",
  "incarnation-fenced",
  "quarantine-active",
  "already-consumed",
  "lease-lost",
  "exclusivity-held",
  "invalid-request",
  "not-found",
  "recovery-paused",
  "reconciliation-proof-invalid",
  "no-reply-right",
  "receipt-unusable",
  "handoff-already-decided",
  "no-continuation",
  "no-invocation",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** Codes no hub reply carries: host-local or internal outcomes. */
export const LOCAL_REFUSALS: ReadonlySet<RefusalCode> = new Set([
  "no-reply-right",
  "receipt-unusable",
  "handoff-already-decided",
  "no-continuation",
  "no-invocation",
]);

export const SETTLED_STATES = [
  "confirmed-applied",
  "definite-refusal",
  "confirmed-absent",
  "operator-resolved",
] as const;
export type SettledState = (typeof SETTLED_STATES)[number];

export const SETTLEMENT_EVIDENCE = [
  "confirmed-applied",
  "definite-refusal",
  "launch-exited",
  "local-burn-attestation",
  "runtime-fence",
  "destination-fenced-guarantee",
  "applied-evidence",
  "sender-and-destination-exclusion",
] as const;
export type SettlementEvidence = (typeof SETTLEMENT_EVIDENCE)[number];

/** The settled state each kind of settlement evidence produces. */
export const SETTLED_BY: Record<SettlementEvidence, SettledState> = {
  "confirmed-applied": "confirmed-applied",
  "definite-refusal": "definite-refusal",
  "launch-exited": "confirmed-applied",
  "local-burn-attestation": "confirmed-absent",
  "runtime-fence": "confirmed-absent",
  "destination-fenced-guarantee": "confirmed-absent",
  "applied-evidence": "operator-resolved",
  "sender-and-destination-exclusion": "operator-resolved",
};

export const PLAIN_DECISIONS = [
  "ack",
  "claimed",
  "renewed",
  "receipt-issued",
  "handoff-started",
  "launched",
  "launch-started",
  "burned-unused",
  "abandoned",
  "escalated",
] as const;

export type HubDecision =
  | { kind: (typeof PLAIN_DECISIONS)[number] }
  | { kind: "released"; exclusivityStillHeld: boolean }
  | { kind: "reserved"; reservation: number }
  | { kind: "admitted"; invocation: number }
  | { kind: "settled"; state: SettledState; evidence: SettlementEvidence }
  | { kind: "refused"; code: RefusalCode; catalogCode: boolean };

export const RESERVATION_STATES = [
  "free",
  "reserved",
  "abandoned",
  "possibly-started",
  "possibly-sent",
  "running",
  "escalated",
  ...SETTLED_STATES,
] as const;
export type ReservationState = (typeof RESERVATION_STATES)[number];

export const OPEN_STATES: ReadonlySet<ReservationState> = new Set([
  "possibly-started",
  "possibly-sent",
  "running",
  "escalated",
]);
export const TERMINAL_STATES: ReadonlySet<ReservationState> = new Set(
  SETTLED_STATES,
);
export const UNADMITTED_STATES: ReadonlySet<ReservationState> = new Set([
  "reserved",
  "abandoned",
]);

export const JOURNAL_ENTRIES = [
  "undecided",
  "handoff-started",
  "burned-unused",
] as const;

export interface HostSummary {
  host: number;
  enabledRevision: number | null;
  issuedRevision: number;
  incarnation: number;
}

export interface LeaseSummary {
  id: number;
  attempt: number;
  host: number;
  incarnation: number;
  grantRevision: number;
}

export interface ReservationSummary {
  id: number;
  attempt: number;
  host: number;
  grantRevision: number;
  incarnation: number;
  lease: number;
  effectKind: EffectKind;
  state: ReservationState;
  evidence: SettlementEvidence | null;
  invocation: number | null;
  auditOk: boolean;
  replyRight: boolean;
  ready: boolean;
  dead: boolean;
  receiptsIssued: number;
  receiptInFlight: boolean;
  journal: (typeof JOURNAL_ENTRIES)[number];
  fenced: boolean;
  senderExcluded: boolean;
  destinationExcluded: boolean;
  authoritativeAbsent: boolean;
  authoritativeApplied: boolean;
  handoffs: number;
  launches: number;
}

export interface StateSummary {
  hosts: HostSummary[];
  quarantine: boolean;
  lease: LeaseSummary | null;
  reservations: ReservationSummary[];
}

export interface HubStep {
  event: HubEvent;
  decision: HubDecision;
  state: StateSummary;
}

export interface HubScenario {
  name: string;
  initial: StateSummary;
  steps: HubStep[];
}

export interface HubControl extends HubScenario {
  fault:
    | "anyGrant"
    | "rivalAfterExpiry"
    | "regrantOnRecover"
    | "bareReadSettles";
}

/** A vectors file that does not match `HubAdmissionVectors`. */
export class HubVectorsShapeError extends Error {
  override name = "HubVectorsShapeError";
}

export interface HubAdmissionVectors {
  model: "JigFormal.HubAdmission.Model";
  scenarios: HubScenario[];
  negativeControls: HubControl[];
}
