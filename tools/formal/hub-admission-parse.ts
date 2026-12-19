import {
  EFFECT_KINDS,
  EVIDENCE,
  EVENT_SHAPES,
  HubVectorsShapeError,
  type FieldKind,
  type HostSummary,
  type HubAdmissionVectors,
  type HubControl,
  type HubDecision,
  type HubEvent,
  type HubScenario,
  type HubStep,
  JOURNAL_ENTRIES,
  LOCAL_REFUSALS,
  type LeaseSummary,
  type Operation,
  PLAIN_DECISIONS,
  REFUSAL_CODES,
  RESERVATION_STATES,
  type ReservationState,
  type ReservationSummary,
  SETTLED_BY,
  SETTLED_STATES,
  SETTLEMENT_EVIDENCE,
  type SettlementEvidence,
  type StateSummary,
} from "./hub-admission-types.ts";

// ---------------------------------------------------------------------------
// Runtime guard. Every object is closed: an unknown or missing key fails.

type Json = Record<string, unknown>;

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
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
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

function uniqueBy<T>(
  items: readonly T[],
  key: (item: T) => number,
  path: string,
): void {
  const seen = new Set<number>();
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) fail(`${path}[${k}]`, "unique");
    seen.add(k);
  }
}

function checkField(kind: FieldKind, value: unknown, path: string): void {
  if (kind === "number") nat(value, path);
  else if (kind === "evidence") oneOf(value, EVIDENCE, path);
  else if (kind === "effectKind") oneOf(value, EFFECT_KINDS, path);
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
  "effectKind",
  "state",
  "evidence",
  "invocation",
  "auditOk",
  "replyRight",
  "ready",
  "dead",
  "receiptsIssued",
  "receiptInFlight",
  "journal",
  "fenced",
  "senderExcluded",
  "destinationExcluded",
  "authoritativeAbsent",
  "authoritativeApplied",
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
    effectKind: oneOf(obj.effectKind, EFFECT_KINDS, at("effectKind")),
    state: obj.state as ReservationState,
    evidence: obj.evidence as SettlementEvidence | null,
    invocation: nullable(obj.invocation, () =>
      nat(obj.invocation, at("invocation")),
    ),
    auditOk: bool(obj.auditOk, at("auditOk")),
    replyRight: bool(obj.replyRight, at("replyRight")),
    ready: bool(obj.ready, at("ready")),
    dead: bool(obj.dead, at("dead")),
    receiptsIssued: nat(obj.receiptsIssued, at("receiptsIssued")),
    receiptInFlight: bool(obj.receiptInFlight, at("receiptInFlight")),
    journal: oneOf(obj.journal, JOURNAL_ENTRIES, at("journal")),
    fenced: bool(obj.fenced, at("fenced")),
    senderExcluded: bool(obj.senderExcluded, at("senderExcluded")),
    destinationExcluded: bool(
      obj.destinationExcluded,
      at("destinationExcluded"),
    ),
    authoritativeAbsent: bool(
      obj.authoritativeAbsent,
      at("authoritativeAbsent"),
    ),
    authoritativeApplied: bool(
      obj.authoritativeApplied,
      at("authoritativeApplied"),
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
  const hosts = list(obj.hosts, `${path}.hosts`, parseHost);
  uniqueBy(hosts, (h) => h.host, `${path}.hosts`);
  const reservations = list(
    obj.reservations,
    `${path}.reservations`,
    parseReservation,
  );
  uniqueBy(reservations, (r) => r.id, `${path}.reservations`);
  reservations.forEach((r, index) => {
    if (r.id !== index)
      fail(`${path}.reservations[${index}].id`, String(index));
  });
  return {
    hosts,
    quarantine: bool(obj.quarantine, `${path}.quarantine`),
    lease: nullable(obj.lease, () => parseLease(obj.lease, `${path}.lease`)),
    reservations,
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
