// Types, a runtime guard and independent safety checks for the typed examples
// the Lean hub-admission model emits into formal/vectors/hub-admission.json
// (formal/JigFormal/HubAdmission/). The hosted hub has no implementation yet,
// so nothing here replays against production code: the checks restate the
// model's safety rules over each recorded step without trusting Lean. They
// read the recorded events, decisions and the authority facts each state
// summary carries (grants, incarnations, quarantine, lease, and what each
// reservation was checked under), and count receipts, handoffs and launches
// from the decisions themselves; the model's own audit flag and counters are
// compared only as a cross-check.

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
  "hub.verify-sender-exclusion": {
    catalogId: null,
    fields: { reservation: "number" },
  },
  "hub.verify-destination-exclusion": {
    catalogId: null,
    fields: { reservation: "number" },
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

type FieldKind = "number" | "evidence" | "adminDecision";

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
  "no-invocation",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** Codes no hub reply carries: host-local or internal outcomes. */
const LOCAL_REFUSALS: ReadonlySet<RefusalCode> = new Set([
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
  "local-burn-attestation",
  "runtime-fence",
  "applied-evidence",
  "sender-and-destination-exclusion",
] as const;
export type SettlementEvidence = (typeof SETTLEMENT_EVIDENCE)[number];

/** The settled state each kind of settlement evidence produces. */
const SETTLED_BY: Record<SettlementEvidence, SettledState> = {
  "confirmed-applied": "confirmed-applied",
  "definite-refusal": "definite-refusal",
  "local-burn-attestation": "confirmed-absent",
  "runtime-fence": "confirmed-absent",
  "applied-evidence": "operator-resolved",
  "sender-and-destination-exclusion": "operator-resolved",
};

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
  state: ReservationState;
  evidence: SettlementEvidence | null;
  invocation: number | null;
  auditOk: boolean;
  replyRight: boolean;
  receiptsIssued: number;
  receiptInFlight: boolean;
  journal: (typeof JOURNAL_ENTRIES)[number];
  fenced: boolean;
  senderExcluded: boolean;
  destinationExcluded: boolean;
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
  else oneOf(value, ["applied", "absent"], path);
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

/** A settled state with the evidence that produces it. */
function settledPair(state: unknown, evidence: unknown, path: string): void {
  const ev = oneOf(evidence, SETTLEMENT_EVIDENCE, `${path}.evidence`);
  if (oneOf(state, SETTLED_STATES, `${path}.state`) !== SETTLED_BY[ev]) {
    fail(`${path}.state`, `${SETTLED_BY[ev]} for ${ev}`);
  }
}

function parseDecisionFields(obj: Json, kind: string, path: string): void {
  if (kind === "released")
    bool(obj.exclusivityStillHeld, `${path}.exclusivityStillHeld`);
  if (kind === "reserved") nat(obj.reservation, `${path}.reservation`);
  if (kind === "admitted") nat(obj.invocation, `${path}.invocation`);
  if (kind === "settled") settledPair(obj.state, obj.evidence, path);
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
    "id",
    "attempt",
    "host",
    "incarnation",
    "grantRevision",
  ]);
  return {
    id: nat(obj.id, `${path}.id`),
    attempt: nat(obj.attempt, `${path}.attempt`),
    host: nat(obj.host, `${path}.host`),
    incarnation: nat(obj.incarnation, `${path}.incarnation`),
    grantRevision: nat(obj.grantRevision, `${path}.grantRevision`),
  };
}

const RESERVATION_KEYS = [
  "id",
  "attempt",
  "host",
  "grantRevision",
  "incarnation",
  "lease",
  "state",
  "evidence",
  "invocation",
  "auditOk",
  "replyRight",
  "receiptsIssued",
  "receiptInFlight",
  "journal",
  "fenced",
  "senderExcluded",
  "destinationExcluded",
  "handoffs",
  "launches",
] as const;

/** Settled states carry their evidence; every other state carries none. */
function reservationOutcome(obj: Json, path: string): void {
  const state = oneOf(obj.state, RESERVATION_STATES, `${path}.state`);
  if ((SETTLED_STATES as readonly string[]).includes(state)) {
    settledPair(state, obj.evidence, path);
  } else if (obj.evidence !== null) {
    fail(`${path}.evidence`, `null for ${state}`);
  }
}

function parseReservation(value: unknown, path: string): ReservationSummary {
  const obj = record(value, path, RESERVATION_KEYS);
  const at = (key: string) => `${path}.${key}`;
  reservationOutcome(obj, path);
  return {
    id: nat(obj.id, at("id")),
    attempt: nat(obj.attempt, at("attempt")),
    host: nat(obj.host, at("host")),
    grantRevision: nat(obj.grantRevision, at("grantRevision")),
    incarnation: nat(obj.incarnation, at("incarnation")),
    lease: nat(obj.lease, at("lease")),
    state: obj.state as ReservationState,
    evidence: obj.evidence as SettlementEvidence | null,
    invocation: nullable(obj.invocation, () =>
      nat(obj.invocation, at("invocation")),
    ),
    auditOk: bool(obj.auditOk, at("auditOk")),
    replyRight: bool(obj.replyRight, at("replyRight")),
    receiptsIssued: nat(obj.receiptsIssued, at("receiptsIssued")),
    receiptInFlight: bool(obj.receiptInFlight, at("receiptInFlight")),
    journal: oneOf(obj.journal, JOURNAL_ENTRIES, at("journal")),
    fenced: bool(obj.fenced, at("fenced")),
    senderExcluded: bool(obj.senderExcluded, at("senderExcluded")),
    destinationExcluded: bool(
      obj.destinationExcluded,
      at("destinationExcluded"),
    ),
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
  | "admission-authority"
  | "one-admission-per-reservation"
  | "refusal-leaves-state"
  | "one-exclusivity-holder"
  | "one-unsettled-effect"
  | "no-bare-read-settlement"
  | "absent-settlement-backed"
  | "settled-outcome-immutable"
  | "one-receipt-one-handoff"
  | "recorded-counts-match"
  | "admission-audited";

export interface Violation {
  rule: SafetyRule;
  step: number;
  detail: string;
}

type Finding = [SafetyRule, string];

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

/** What the history so far did to one reservation, counted from accepted
    decisions and events rather than read from the state summary. */
interface Tally {
  admissions: number;
  receipts: number;
  handoffs: number;
  launches: number;
  burned: boolean;
  fenced: boolean;
  senderExcluded: boolean;
  destinationExcluded: boolean;
}

function emptyTally(): Tally {
  return {
    admissions: 0,
    receipts: 0,
    handoffs: 0,
    launches: 0,
    burned: false,
    fenced: false,
    senderExcluded: false,
    destinationExcluded: false,
  };
}

const DECISION_TALLY: Partial<Record<HubDecision["kind"], (t: Tally) => void>> =
  {
    admitted: (t) => {
      t.admissions += 1;
    },
    "receipt-issued": (t) => {
      t.receipts += 1;
    },
    "handoff-started": (t) => {
      t.handoffs += 1;
    },
    launched: (t) => {
      t.launches += 1;
    },
    "burned-unused": (t) => {
      t.burned = true;
    },
  };

const EVENT_TALLY: Partial<Record<Operation, (t: Tally) => void>> = {
  "host.runtime-fence": (t) => {
    t.fenced = true;
  },
  "hub.verify-sender-exclusion": (t) => {
    t.senderExcluded = true;
  },
  "hub.verify-destination-exclusion": (t) => {
    t.destinationExcluded = true;
  },
};

type Tallies = Map<number, Tally>;

function tallyOf(tallies: Tallies, r: number): Tally {
  const found = tallies.get(r) ?? emptyTally();
  tallies.set(r, found);
  return found;
}

/** Fold one accepted step into the per-reservation tallies. */
function recordStep(tallies: Tallies, step: HubStep): void {
  const r = step.event.reservation;
  if (step.decision.kind === "refused" || r === undefined) return;
  const t = tallyOf(tallies, r);
  DECISION_TALLY[step.decision.kind]?.(t);
  EVENT_TALLY[step.event.op]?.(t);
}

function enabledRevision(state: StateSummary, host: number): number | null {
  return state.hosts.find((h) => h.host === host)?.enabledRevision ?? null;
}

/** Why the previous state gave no authority to admit reservation `r`, or
    null when it did: the reservation's checked revision is its host's
    enabled one, its creating incarnation is live, no quarantine is active,
    and the live lease is the reservation's own under an enabled revision. */
function missingAuthority(prev: StateSummary, r: number): string | null {
  const res = prev.reservations.find((x) => x.id === r);
  if (res?.state !== "reserved") return `reservation ${r} not reserved`;
  const host = prev.hosts.find((h) => h.host === res.host);
  const lease = prev.lease;
  const checks: [boolean, string][] = [
    [enabledRevision(prev, res.host) === res.grantRevision, "revision"],
    [host?.incarnation === res.incarnation, "incarnation"],
    [!prev.quarantine, "quarantine"],
    [lease?.id === res.lease && lease.attempt === res.attempt, "lease"],
    [
      lease !== null &&
        enabledRevision(prev, lease.host) === lease.grantRevision,
      "lease revision",
    ],
  ];
  const failed = checks.find(([holds]) => !holds);
  return failed === undefined ? null : `reservation ${r} ${failed[1]}`;
}

/** Evidence an absent settlement needs, read from the counted history. */
const ABSENT_PROOF: Partial<Record<SettlementEvidence, (t: Tally) => boolean>> =
  {
    "local-burn-attestation": (t) =>
      t.burned && t.handoffs === 0 && t.launches === 0,
    "runtime-fence": (t) => t.fenced && t.launches === 0,
    "sender-and-destination-exclusion": (t) =>
      t.senderExcluded && t.destinationExcluded,
  };

interface StepContext {
  prev: StateSummary;
  step: HubStep;
  /** Tallies including this step. */
  tallies: Tallies;
}

type StepCheck = (ctx: StepContext) => Finding[];

const checkAdmission: StepCheck = ({ prev, step, tallies }) => {
  const r = step.event.reservation;
  if (step.decision.kind !== "admitted" || r === undefined) return [];
  const found: Finding[] = [];
  const missing = missingAuthority(prev, r);
  if (missing !== null) found.push(["admission-authority", missing]);
  if ((tallies.get(r)?.admissions ?? 0) > 1) {
    found.push(["one-admission-per-reservation", `reservation ${r}`]);
  }
  return found;
};

const checkRefusal: StepCheck = ({ prev, step }) =>
  step.decision.kind === "refused" && !Bun.deepEquals(prev, step.state, true)
    ? [["refusal-leaves-state", step.decision.code]]
    : [];

const checkBareRead: StepCheck = ({ step }) =>
  step.event.evidence === "bare-absence-read" &&
  step.decision.kind !== "refused"
    ? [["no-bare-read-settlement", step.decision.kind]]
    : [];

const checkAbsent: StepCheck = ({ step, tallies }) => {
  const { decision } = step;
  const r = step.event.reservation;
  if (decision.kind !== "settled" || r === undefined) return [];
  const proof = ABSENT_PROOF[decision.evidence];
  if (proof === undefined || proof(tallyOf(tallies, r))) return [];
  return [
    ["absent-settlement-backed", `reservation ${r} ${decision.evidence}`],
  ];
};

const checkSettled: StepCheck = ({ prev, step }) =>
  prev.reservations
    .filter((r) => TERMINAL.has(r.state))
    .filter((r) => {
      const later = step.state.reservations.find((n) => n.id === r.id);
      return later?.state !== r.state || later.evidence !== r.evidence;
    })
    .map((r) => ["settled-outcome-immutable", `reservation ${r.id} left`]);

/** Receipts at most one, handoffs within one and within the receipts,
    launches within the handoffs, all counted from decisions. */
const checkCounts: StepCheck = ({ tallies }) =>
  [...tallies.entries()]
    .filter(
      ([, t]) =>
        t.receipts > 1 ||
        t.handoffs > Math.min(1, t.receipts) ||
        t.launches > t.handoffs,
    )
    .map(([r]) => ["one-receipt-one-handoff", `reservation ${r}`]);

/** Cross-check: the model's counters and audit flag agree with the counted
    history. */
function crossCheck(r: ReservationSummary, t: Tally): Finding[] {
  const found: Finding[] = [];
  const counted = [t.receipts, t.handoffs, t.launches];
  const recorded = [r.receiptsIssued, r.handoffs, r.launches];
  if (!Bun.deepEquals(counted, recorded)) {
    found.push(["recorded-counts-match", `reservation ${r.id}`]);
  }
  if (!UNADMITTED.has(r.state) && !r.auditOk) {
    found.push(["admission-audited", `reservation ${r.id}`]);
  }
  return found;
}

const checkState: StepCheck = ({ step, tallies }) => {
  const { state } = step;
  const found: Finding[] = [];
  if (holders(state).size > 1) {
    found.push(["one-exclusivity-holder", "two holders"]);
  }
  if (state.reservations.filter((r) => OPEN_STATES.has(r.state)).length > 1) {
    found.push(["one-unsettled-effect", "two unsettled effects"]);
  }
  for (const r of state.reservations) {
    found.push(...crossCheck(r, tallies.get(r.id) ?? emptyTally()));
  }
  return found;
};

const STEP_CHECKS: readonly StepCheck[] = [
  checkAdmission,
  checkRefusal,
  checkBareRead,
  checkAbsent,
  checkSettled,
  checkCounts,
  checkState,
];

/** Every safety fact a recorded history breaks, in step order. */
export function safetyViolations(scenario: HubScenario): Violation[] {
  const tallies: Tallies = new Map();
  const found: Violation[] = [];
  let prev = scenario.initial;
  scenario.steps.forEach((step, index) => {
    recordStep(tallies, step);
    for (const check of STEP_CHECKS) {
      for (const [rule, detail] of check({ prev, step, tallies })) {
        found.push({ rule, step: index, detail });
      }
    }
    prev = step.state;
  });
  return found;
}
