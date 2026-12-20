// Writes the replay cases as Quint source and reads a Quint trace back as the
// decision and state summaries of formal/vectors/hub-admission.json. Quint has
// no optional values, so an absent integer is -1 and an absent string is "".

import { isRecord } from "../../../lib/record.ts";
import type {
  HubDecision,
  HubEvent,
  RefusalCode,
  ReservationSummary,
  SettledState,
  SettlementEvidence,
  StateSummary,
} from "../hub-admission-types.ts";
import {
  PLAIN_DECISIONS,
  REFUSAL_CODES,
  SETTLED_STATES,
  SETTLEMENT_EVIDENCE,
} from "../hub-admission-types.ts";
import type { ReplayCase } from "./cases.ts";

/** A Quint run that did not produce a trustworthy trace. */
export type QuintReplayCode =
  | "quint-run-failed"
  | "quint-timeout"
  | "quint-trace-invalid"
  | "quint-unknown-decision"
  | "quint-input-invalid";

export class QuintReplayError extends Error {
  readonly code: QuintReplayCode;
  constructor(code: QuintReplayCode, message: string) {
    super(message);
    this.name = "QuintReplayError";
    this.code = code;
  }
}

const NO_LEASE = `{ id: -1, attempt: 0, host: 0, incarnation: 0, grantRevision: 0 }`;

const literal = (value: string | number | boolean): string =>
  typeof value === "string" ? JSON.stringify(value) : String(value);

const record = (fields: Record<string, string | number | boolean>): string =>
  `{ ${Object.entries(fields)
    .map(([key, value]) => `${key}: ${literal(value)}`)
    .join(", ")} }`;

function reservationLiteral(r: ReservationSummary): string {
  return record({
    id: r.id,
    attempt: r.attempt,
    host: r.host,
    grantRevision: r.grantRevision,
    incarnation: r.incarnation,
    lease: r.lease,
    effectKind: r.effectKind,
    state: r.state,
    evidence: r.evidence ?? "",
    invocation: r.invocation ?? -1,
    auditOk: r.auditOk,
    replyRight: r.replyRight,
    ready: r.ready,
    dead: r.dead,
    receiptsIssued: r.receiptsIssued,
    receiptInFlight: r.receiptInFlight,
    journal: r.journal,
    fenced: r.fenced,
    senderExcluded: r.senderExcluded,
    destinationExcluded: r.destinationExcluded,
    authoritativeAbsent: r.authoritativeAbsent,
    authoritativeApplied: r.authoritativeApplied,
    handoffs: r.handoffs,
    launches: r.launches,
  });
}

function leaseLiteral(lease: StateSummary["lease"]): string {
  if (lease === null) return NO_LEASE;
  return record({
    id: lease.id,
    attempt: lease.attempt,
    host: lease.host,
    incarnation: lease.incarnation,
    grantRevision: lease.grantRevision,
  });
}

export function stateLiteral(state: StateSummary): string {
  const hosts = state.hosts.map((h) =>
    record({
      host: h.host,
      enabledRevision: h.enabledRevision ?? -1,
      issuedRevision: h.issuedRevision,
      incarnation: h.incarnation,
    }),
  );
  const nextLease = state.lease === null ? 0 : state.lease.id + 1;
  return [
    `{ hosts: [${hosts.join(", ")}]`,
    `quarantine: ${state.quarantine}`,
    `lease: ${leaseLiteral(state.lease)}`,
    `reservations: [${state.reservations.map(reservationLiteral).join(", ")}]`,
    `nextLease: ${nextLease} }`,
  ].join(", ");
}

export function eventLiteral(event: HubEvent): string {
  return record({
    op: event.op,
    host: event.host ?? -1,
    attempt: event.attempt ?? -1,
    grantRevision: event.grantRevision ?? -1,
    leaseId: event.leaseId ?? -1,
    incarnation: event.incarnation ?? -1,
    reservation: event.reservation ?? -1,
    invocation: event.invocation ?? -1,
    evidence: event.evidence ?? "",
    decision: event.decision ?? "",
    effectKind: event.effectKind ?? "",
  });
}

export function caseLiteral(entry: ReplayCase): string {
  return [
    `{ name: ${literal(entry.name)}`,
    `fault: ${literal(entry.fault)}`,
    `initial: ${stateLiteral(entry.initial)}`,
    `events: [${entry.steps.map((s) => eventLiteral(s.event)).join(",\n      ")}] }`,
  ].join(", ");
}

// ---- reading a trace --------------------------------------------------------

function fail(message: string): never {
  throw new QuintReplayError("quint-trace-invalid", message);
}

/** An ITF value read as a number; large integers arrive as `{"#bigint"}`. */
function num(value: unknown, what: string): number {
  if (typeof value === "number") return value;
  if (isRecord(value) && typeof value["#bigint"] === "string")
    return Number(value["#bigint"]);
  return fail(`${what} is not a number`);
}

function str(value: unknown, what: string): string {
  return typeof value === "string" ? value : fail(`${what} is not a string`);
}

function bool(value: unknown, what: string): boolean {
  return typeof value === "boolean" ? value : fail(`${what} is not a boolean`);
}

function rec(value: unknown, what: string): Record<string, unknown> {
  return isRecord(value) ? value : fail(`${what} is not a record`);
}

function list(value: unknown, what: string): unknown[] {
  return Array.isArray(value) ? value : fail(`${what} is not a list`);
}

const orNull = (n: number): number | null => (n === -1 ? null : n);

function readReservation(raw: unknown): ReservationSummary {
  const r = rec(raw, "reservation");
  const n = (key: string) => num(r[key], `reservation.${key}`);
  const s = (key: string) => str(r[key], `reservation.${key}`);
  const b = (key: string) => bool(r[key], `reservation.${key}`);
  return {
    id: n("id"),
    attempt: n("attempt"),
    host: n("host"),
    grantRevision: n("grantRevision"),
    incarnation: n("incarnation"),
    lease: n("lease"),
    effectKind: s("effectKind") as ReservationSummary["effectKind"],
    state: s("state") as ReservationSummary["state"],
    evidence: (s("evidence") || null) as ReservationSummary["evidence"],
    invocation: orNull(n("invocation")),
    auditOk: b("auditOk"),
    replyRight: b("replyRight"),
    ready: b("ready"),
    dead: b("dead"),
    receiptsIssued: n("receiptsIssued"),
    receiptInFlight: b("receiptInFlight"),
    journal: s("journal") as ReservationSummary["journal"],
    fenced: b("fenced"),
    senderExcluded: b("senderExcluded"),
    destinationExcluded: b("destinationExcluded"),
    authoritativeAbsent: b("authoritativeAbsent"),
    authoritativeApplied: b("authoritativeApplied"),
    handoffs: n("handoffs"),
    launches: n("launches"),
  };
}

export function readState(raw: unknown): StateSummary {
  const s = rec(raw, "state");
  const lease = rec(s.lease, "state.lease");
  const leaseId = num(lease.id, "lease.id");
  return {
    hosts: list(s.hosts, "state.hosts").map((h) => {
      const host = rec(h, "host");
      return {
        host: num(host.host, "host.host"),
        enabledRevision: orNull(num(host.enabledRevision, "host.enabled")),
        issuedRevision: num(host.issuedRevision, "host.issued"),
        incarnation: num(host.incarnation, "host.incarnation"),
      };
    }),
    quarantine: bool(s.quarantine, "state.quarantine"),
    lease:
      leaseId === -1
        ? null
        : {
            id: leaseId,
            attempt: num(lease.attempt, "lease.attempt"),
            host: num(lease.host, "lease.host"),
            incarnation: num(lease.incarnation, "lease.incarnation"),
            grantRevision: num(lease.grantRevision, "lease.grantRevision"),
          },
    reservations: list(s.reservations, "state.reservations").map(
      readReservation,
    ),
  };
}

const isPlain = (kind: string): boolean =>
  (PLAIN_DECISIONS as readonly string[]).includes(kind);

function oneOf<T extends string>(
  options: readonly T[],
  value: string,
  what: string,
): T {
  const found = options.find((option) => option === value);
  if (found === undefined)
    throw new QuintReplayError(
      "quint-unknown-decision",
      `Quint returned ${what} ${JSON.stringify(value)}`,
    );
  return found;
}

export function readDecision(raw: unknown): HubDecision {
  const d = rec(raw, "decision");
  const kind = str(d.kind, "decision.kind");
  if (isPlain(kind)) return { kind } as HubDecision;
  if (kind === "released")
    return {
      kind,
      exclusivityStillHeld: bool(
        d.exclusivityStillHeld,
        "exclusivityStillHeld",
      ),
    };
  if (kind === "reserved")
    return { kind, reservation: num(d.reservation, "decision.reservation") };
  if (kind === "admitted")
    return { kind, invocation: num(d.invocation, "decision.invocation") };
  if (kind === "settled") return readSettled(d);
  if (kind === "refused")
    return {
      kind,
      code: oneOf<RefusalCode>(REFUSAL_CODES, str(d.code, "code"), "code"),
      catalogCode: bool(d.catalogCode, "decision.catalogCode"),
    };
  throw new QuintReplayError(
    "quint-unknown-decision",
    `Quint returned the decision kind ${JSON.stringify(kind)}`,
  );
}

function readSettled(d: Record<string, unknown>): HubDecision {
  return {
    kind: "settled",
    state: oneOf<SettledState>(
      SETTLED_STATES,
      str(d.state, "decision.state"),
      "settled state",
    ),
    evidence: oneOf<SettlementEvidence>(
      SETTLEMENT_EVIDENCE,
      str(d.evidence, "decision.evidence"),
      "settlement evidence",
    ),
  };
}
