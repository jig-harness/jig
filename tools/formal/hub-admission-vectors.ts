// Types, a runtime guard and independent safety checks for the typed examples
// the Lean hub-admission model emits into formal/vectors/hub-admission.json
// (formal/JigFormal/HubAdmission/). The hosted hub has no implementation yet,
// so nothing here replays against production code: the checks restate the
// model's safety rules over each recorded step without trusting Lean.

/** Every operation a step can name, with its catalog identifier (null for a
    step no hub request carries) and the arguments it records. */
const EVENT_SHAPES = {
  "grant.revoke": { catalogId: "OP-EFF-07", fields: { host: "number" } },
  "grant.issue": { catalogId: "OP-EFF-07", fields: { host: "number" } },
  "host.hello": { catalogId: "OP-ID-06", fields: { host: "number" } },
  "restore.fence": { catalogId: null, fields: {} },
  "restore.open": { catalogId: null, fields: {} },
  "work.claim": {
    catalogId: "OP-HOST-04",
    fields: { attempt: "number", host: "number", grantRevision: "number" },
  },
  "lease.renew": { catalogId: "OP-HOST-05", fields: { attempt: "number" } },
  "lease.release": { catalogId: "OP-HOST-06", fields: { attempt: "number" } },
  "lease.expire": { catalogId: null, fields: {} },
  "effect.reserve": {
    catalogId: "OP-EFF-01",
    fields: { attempt: "number", host: "number", grantRevision: "number" },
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
  "host.burn-unused": { catalogId: null, fields: { reservation: "number" } },
  "host.crash": { catalogId: null, fields: { host: "number" } },
  "host.launch": { catalogId: null, fields: { reservation: "number" } },
  "host.runtime-fence": { catalogId: null, fields: { reservation: "number" } },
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
    fields: {
      reservation: "number",
      decision: "adminDecision",
      appliedEvidence: "boolean?",
      senderExclusion: "boolean?",
      destinationExclusion: "boolean?",
    },
  },
} as const;

type FieldKind = "number" | "boolean?" | "evidence" | "adminDecision";

export type Operation = keyof typeof EVENT_SHAPES;

export const EVIDENCE = [
  "confirmed-applied",
  "definite-refusal",
  "local-burn-attestation",
  "runtime-fence",
  "bare-absence-read",
  "operator-resolved",
] as const;
export type Evidence = (typeof EVIDENCE)[number];

export interface HubEvent {
  op: Operation;
  catalogId: string | null;
  host?: number;
  attempt?: number;
  grantRevision?: number;
  reservation?: number;
  invocation?: number;
  evidence?: Evidence;
  decision?: "applied" | "absent";
  appliedEvidence?: boolean;
  senderExclusion?: boolean;
  destinationExclusion?: boolean;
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
  "reconciliation-proof-invalid",
  "no-reply-right",
  "receipt-unusable",
  "handoff-already-decided",
  "no-continuation",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** Codes no hub reply carries: host-local or internal outcomes. */
const LOCAL_REFUSALS: ReadonlySet<RefusalCode> = new Set([
  "no-reply-right",
  "receipt-unusable",
  "handoff-already-decided",
  "no-continuation",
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
  "local-burn-attestation",
  "runtime-fence",
  "applied-evidence",
  "sender-and-destination-exclusion",
] as const;
export type SettlementEvidence = (typeof SETTLEMENT_EVIDENCE)[number];

const PLAIN_DECISIONS = [
  "ack",
  "claimed",
  "renewed",
  "receipt-issued",
  "handoff-started",
  "launched",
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
  "reserved",
  "abandoned",
  "possibly-sent",
  "escalated",
  ...SETTLED_STATES,
] as const;
export type ReservationState = (typeof RESERVATION_STATES)[number];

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
  attempt: number;
  host: number;
  incarnation: number;
  grantRevision: number;
}

export interface ReservationSummary {
  id: number;
  attempt: number;
  state: ReservationState;
  evidence: SettlementEvidence | null;
  invocation: number | null;
  auditOk: boolean;
  replyRight: boolean;
  receiptsIssued: number;
  receiptInFlight: boolean;
  journal: (typeof JOURNAL_ENTRIES)[number];
  fenced: boolean;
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

export interface HubAdmissionVectors {
  model: "JigFormal.HubAdmission.Model";
  scenarios: HubScenario[];
  negativeControls: HubControl[];
}

// ---------------------------------------------------------------------------
// Runtime guard. Every object is closed: an unknown or missing key fails.

type Json = Record<string, unknown>;

/** A vectors file that does not match `HubAdmissionVectors`. */
export class HubVectorsShapeError extends Error {
  override name = "HubVectorsShapeError";
}

function fail(path: string, expected: string): never {
  throw new HubVectorsShapeError(
    `hub-admission vectors: ${path} must be ${expected}`,
  );
}

function record(value: unknown, path: string, keys: readonly string[]): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "an object");
  }
  const obj = value as Json;
  for (const key of Object.keys(obj)) {
    if (!keys.includes(key)) fail(`${path}.${key}`, "absent");
  }
  return obj;
}

function nat(value: unknown, path: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    fail(path, "a natural number");
  }
  return value as number;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail(path, "a boolean");
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(path, `one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function list<T>(
  value: unknown,
  path: string,
  item: (v: unknown, p: string) => T,
): T[] {
  if (!Array.isArray(value)) fail(path, "an array");
  return value.map((v, i) => item(v, `${path}[${i}]`));
}

function nullable<T>(value: unknown, read: () => T): T | null {
  return value === null ? null : read();
}

function checkField(kind: FieldKind, value: unknown, path: string): void {
  if (kind === "number") nat(value, path);
  else if (kind === "evidence") oneOf(value, EVIDENCE, path);
  else if (kind === "adminDecision") oneOf(value, ["applied", "absent"], path);
  else if (value !== undefined) bool(value, path);
}

function parseEvent(value: unknown, path: string): HubEvent {
  const op = oneOf(
    (value as Json | null)?.op,
    Object.keys(EVENT_SHAPES) as Operation[],
    `${path}.op`,
  );
  const shape = EVENT_SHAPES[op];
  const fields: Record<string, FieldKind> = shape.fields;
  const obj = record(value, path, ["op", "catalogId", ...Object.keys(fields)]);
  if (obj.catalogId !== shape.catalogId) {
    fail(`${path}.catalogId`, String(shape.catalogId));
  }
  for (const [key, kind] of Object.entries(fields)) {
    checkField(kind, obj[key], `${path}.${key}`);
  }
  return obj as unknown as HubEvent;
}

const DECISION_FIELDS: Record<string, readonly string[]> = {
  released: ["exclusivityStillHeld"],
  reserved: ["reservation"],
  admitted: ["invocation"],
  settled: ["state", "evidence"],
  refused: ["code", "catalogCode"],
};

function parseDecisionFields(obj: Json, kind: string, path: string): void {
  if (kind === "released")
    bool(obj.exclusivityStillHeld, `${path}.exclusivityStillHeld`);
  if (kind === "reserved") nat(obj.reservation, `${path}.reservation`);
  if (kind === "admitted") nat(obj.invocation, `${path}.invocation`);
  if (kind === "settled") {
    oneOf(obj.state, SETTLED_STATES, `${path}.state`);
    oneOf(obj.evidence, SETTLEMENT_EVIDENCE, `${path}.evidence`);
  }
  if (kind === "refused") {
    const code = oneOf(obj.code, REFUSAL_CODES, `${path}.code`);
    if (
      bool(obj.catalogCode, `${path}.catalogCode`) === LOCAL_REFUSALS.has(code)
    ) {
      fail(`${path}.catalogCode`, `${!LOCAL_REFUSALS.has(code)} for ${code}`);
    }
  }
}

function parseDecision(value: unknown, path: string): HubDecision {
  const kind = oneOf(
    (value as Json | null)?.kind,
    [...PLAIN_DECISIONS, ...Object.keys(DECISION_FIELDS)],
    `${path}.kind`,
  );
  const obj = record(value, path, ["kind", ...(DECISION_FIELDS[kind] ?? [])]);
  parseDecisionFields(obj, kind, path);
  return obj as unknown as HubDecision;
}

function parseHost(value: unknown, path: string): HostSummary {
  const obj = record(value, path, [
    "host",
    "enabledRevision",
    "issuedRevision",
    "incarnation",
  ]);
  return {
    host: nat(obj.host, `${path}.host`),
    enabledRevision: nullable(obj.enabledRevision, () =>
      nat(obj.enabledRevision, `${path}.enabledRevision`),
    ),
    issuedRevision: nat(obj.issuedRevision, `${path}.issuedRevision`),
    incarnation: nat(obj.incarnation, `${path}.incarnation`),
  };
}

function parseLease(value: unknown, path: string): LeaseSummary {
  const obj = record(value, path, [
    "attempt",
    "host",
    "incarnation",
    "grantRevision",
  ]);
  return {
    attempt: nat(obj.attempt, `${path}.attempt`),
    host: nat(obj.host, `${path}.host`),
    incarnation: nat(obj.incarnation, `${path}.incarnation`),
    grantRevision: nat(obj.grantRevision, `${path}.grantRevision`),
  };
}

const RESERVATION_KEYS = [
  "id",
  "attempt",
  "state",
  "evidence",
  "invocation",
  "auditOk",
  "replyRight",
  "receiptsIssued",
  "receiptInFlight",
  "journal",
  "fenced",
  "handoffs",
  "launches",
] as const;

function parseReservation(value: unknown, path: string): ReservationSummary {
  const obj = record(value, path, RESERVATION_KEYS);
  const at = (key: string) => `${path}.${key}`;
  return {
    id: nat(obj.id, at("id")),
    attempt: nat(obj.attempt, at("attempt")),
    state: oneOf(obj.state, RESERVATION_STATES, at("state")),
    evidence: nullable(obj.evidence, () =>
      oneOf(obj.evidence, SETTLEMENT_EVIDENCE, at("evidence")),
    ),
    invocation: nullable(obj.invocation, () =>
      nat(obj.invocation, at("invocation")),
    ),
    auditOk: bool(obj.auditOk, at("auditOk")),
    replyRight: bool(obj.replyRight, at("replyRight")),
    receiptsIssued: nat(obj.receiptsIssued, at("receiptsIssued")),
    receiptInFlight: bool(obj.receiptInFlight, at("receiptInFlight")),
    journal: oneOf(obj.journal, JOURNAL_ENTRIES, at("journal")),
    fenced: bool(obj.fenced, at("fenced")),
    handoffs: nat(obj.handoffs, at("handoffs")),
    launches: nat(obj.launches, at("launches")),
  };
}

function parseState(value: unknown, path: string): StateSummary {
  const obj = record(value, path, [
    "hosts",
    "quarantine",
    "lease",
    "reservations",
  ]);
  return {
    hosts: list(obj.hosts, `${path}.hosts`, parseHost),
    quarantine: bool(obj.quarantine, `${path}.quarantine`),
    lease: nullable(obj.lease, () => parseLease(obj.lease, `${path}.lease`)),
    reservations: list(
      obj.reservations,
      `${path}.reservations`,
      parseReservation,
    ),
  };
}

function parseStep(value: unknown, path: string): HubStep {
  const obj = record(value, path, ["event", "decision", "state"]);
  return {
    event: parseEvent(obj.event, `${path}.event`),
    decision: parseDecision(obj.decision, `${path}.decision`),
    state: parseState(obj.state, `${path}.state`),
  };
}

function parseScenario(
  value: unknown,
  path: string,
  keys: readonly string[],
): HubScenario {
  const obj = record(value, path, ["name", "initial", "steps", ...keys]);
  if (typeof obj.name !== "string" || obj.name === "")
    fail(`${path}.name`, "a name");
  return {
    name: obj.name,
    initial: parseState(obj.initial, `${path}.initial`),
    steps: list(obj.steps, `${path}.steps`, parseStep),
  };
}

const FAULTS = [
  "anyGrant",
  "rivalAfterExpiry",
  "regrantOnRecover",
  "bareReadSettles",
] as const;

function parseControl(value: unknown, path: string): HubControl {
  const scenario = parseScenario(value, path, ["fault"]);
  const fault = oneOf((value as Json).fault, FAULTS, `${path}.fault`);
  return { ...scenario, fault };
}

/** The vectors, validated against `HubAdmissionVectors`; throws on the first
    mismatch with the JSON path that failed. */
export function parseHubAdmissionVectors(raw: unknown): HubAdmissionVectors {
  const obj = record(raw, "$", ["model", "scenarios", "negativeControls"]);
  oneOf(obj.model, ["JigFormal.HubAdmission.Model"], "$.model");
  return {
    model: "JigFormal.HubAdmission.Model",
    scenarios: list(obj.scenarios, "$.scenarios", (v, p) =>
      parseScenario(v, p, []),
    ),
    negativeControls: list(
      obj.negativeControls,
      "$.negativeControls",
      parseControl,
    ),
  };
}

// ---------------------------------------------------------------------------
// Safety facts, checked on every recorded step independently of Lean.

export type SafetyRule =
  | "one-admission-per-reservation"
  | "refusal-leaves-state"
  | "one-exclusivity-holder"
  | "no-bare-read-settlement"
  | "absent-settlement-backed"
  | "settled-outcome-immutable"
  | "one-receipt-one-handoff"
  | "admission-audited";

export interface Violation {
  rule: SafetyRule;
  step: number;
  detail: string;
}

const OPEN_STATES: ReadonlySet<ReservationState> = new Set([
  "possibly-sent",
  "escalated",
]);
const TERMINAL: ReadonlySet<ReservationState> = new Set(SETTLED_STATES);
const UNADMITTED: ReadonlySet<ReservationState> = new Set([
  "reserved",
  "abandoned",
]);

/** Attempts holding exclusivity: the lease's and every unsettled effect's. */
export function holders(state: StateSummary): Set<number> {
  const result = new Set<number>();
  if (state.lease !== null) result.add(state.lease.attempt);
  for (const r of state.reservations) {
    if (OPEN_STATES.has(r.state)) result.add(r.attempt);
  }
  return result;
}

/** Receipts at most one, launches within handoffs, handoffs within one and
    within the receipts issued. */
function countsHold(r: ReservationSummary): boolean {
  const handoffsBounded = r.handoffs <= Math.min(1, r.receiptsIssued);
  return r.receiptsIssued <= 1 && r.launches <= r.handoffs && handoffsBounded;
}

const FENCE_EVIDENCE: ReadonlySet<SettlementEvidence | null> = new Set([
  "runtime-fence",
  "sender-and-destination-exclusion",
]);

/** An absent outcome rests on a journal that never started a handoff or on
    a fence that bars any later start. */
function absentBacked(r: ReservationSummary): boolean {
  const absent =
    r.state === "confirmed-absent" ||
    r.evidence === "sender-and-destination-exclusion";
  if (!absent) return true;
  if (FENCE_EVIDENCE.has(r.evidence)) return r.fenced;
  const burned = r.journal === "burned-unused" && r.handoffs === 0;
  return r.evidence === "local-burn-attestation" && burned;
}

function reservationFacts(r: ReservationSummary): [SafetyRule, string][] {
  const facts: [SafetyRule, boolean, string][] = [
    ["one-receipt-one-handoff", countsHold(r), "counts"],
    [
      "admission-audited",
      UNADMITTED.has(r.state) || r.auditOk,
      "admitted without audit",
    ],
    ["absent-settlement-backed", absentBacked(r), "absent without proof"],
  ];
  return facts
    .filter(([, holds]) => !holds)
    .map(([rule, , detail]) => [rule, `reservation ${r.id} ${detail}`]);
}

function stateViolations(state: StateSummary, step: number): Violation[] {
  const found: Violation[] = [];
  if (holders(state).size > 1) {
    found.push({ rule: "one-exclusivity-holder", step, detail: "two holders" });
  }
  for (const r of state.reservations) {
    for (const [rule, detail] of reservationFacts(r))
      found.push({ rule, step, detail });
  }
  return found;
}

function settledChanges(prev: StateSummary, next: StateSummary): string[] {
  return prev.reservations
    .filter((r) => TERMINAL.has(r.state))
    .filter((r) => {
      const later = next.reservations.find((n) => n.id === r.id);
      return later?.state !== r.state || later.evidence !== r.evidence;
    })
    .map((r) => `reservation ${r.id} left ${r.state}`);
}

function stepViolations(
  prev: StateSummary,
  step: HubStep,
  index: number,
  admitted: Set<number>,
): Violation[] {
  const found = stateViolations(step.state, index);
  const { event, decision } = step;
  if (decision.kind === "refused" && !Bun.deepEquals(prev, step.state, true)) {
    found.push({
      rule: "refusal-leaves-state",
      step: index,
      detail: decision.code,
    });
  }
  if (decision.kind === "admitted") {
    const r = event.reservation ?? -1;
    if (admitted.has(r)) {
      found.push({
        rule: "one-admission-per-reservation",
        step: index,
        detail: `reservation ${r}`,
      });
    }
    admitted.add(r);
  }
  if (event.evidence === "bare-absence-read" && decision.kind !== "refused") {
    found.push({
      rule: "no-bare-read-settlement",
      step: index,
      detail: decision.kind,
    });
  }
  for (const detail of settledChanges(prev, step.state)) {
    found.push({ rule: "settled-outcome-immutable", step: index, detail });
  }
  return found;
}

/** Every safety fact a recorded history breaks, in step order. */
export function safetyViolations(scenario: HubScenario): Violation[] {
  const admitted = new Set<number>();
  const found = stateViolations(scenario.initial, -1);
  let prev = scenario.initial;
  scenario.steps.forEach((step, index) => {
    found.push(...stepViolations(prev, step, index, admitted));
    prev = step.state;
  });
  return found;
}
