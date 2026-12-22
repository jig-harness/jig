// The four facets compared at every step of a replay, and the comparison.
//
// A replay layer (the real SQLite storage, the test-only contract subject)
// answers each recorded event of a case. The Lean model recorded what should
// happen; this module projects that into what a layer can be asked, and
// reports each difference with the case, step, event and facet. A facet a
// layer cannot observe for an operation is left out of its observation and
// named in the report, never treated as equal; a single field it cannot show is
// declared the same way (fields.ts).

import {
  type HubDecision,
  type HubEvent,
  OPEN_STATES,
  type ReservationState,
  type StateSummary,
} from "../hub-admission-types.ts";
import { canonicalJson, type ReplayCase, type ReplayStep } from "./cases.ts";

export const FACETS = ["decision", "state", "durable", "effects"] as const;
export type Facet = (typeof FACETS)[number];

/** What the Hub answered: its kind, the refusal code, and the identifiers or
    settlement it names. */
export interface DecisionFacet {
  kind: string;
  code?: string;
  reservation?: number;
  invocation?: number;
  state?: string;
  evidence?: string;
  exclusivityStillHeld?: boolean;
}

/** A grant revision in the model's numbering. A text value is a stored revision
    that stands for no model revision, so it never equals the model's. */
export type Revision = number | string;

/** What the Hub serves now: whether a restore still holds admissions, each
    host's enabled grant revision, the live lease and each reservation's phase. */
export interface StateFacet {
  /** A layer that keeps no quarantine of its own declares the field. */
  quarantine?: boolean;
  grants: { host: number; enabled: Revision | null }[];
  lease: { attempt: number; host: number } | null;
  reservations: { id: number; phase: string }[];
}

/** A stored reservation. The optional fields are the ones a layer may declare
    it cannot show. */
export interface ReservationRecord {
  id: number;
  state: string;
  invocation: number | null;
  attempt: number;
  host: number;
  effectKind: string;
  grantRevision?: Revision | null;
  evidence?: string | null;
}

/** What survives a crash, read back from stored records. */
export interface DurableFacet {
  lease: { attempt: number; host: number; grantRevision?: Revision } | null;
  reservations: ReservationRecord[];
  /** The admitted effect that holds the exclusive target, if any. */
  targetHeldBy?: number | null;
}

/** What this one step did outside the served state: the entries it appended to
    the recovery log, the receipts issued, handoffs started and launches made. */
export interface EffectsFacet {
  logAppends: number;
  receipts: number;
  handoffs: number;
  launches: number;
}

export interface Facets {
  decision: DecisionFacet;
  state: StateFacet;
  durable: DurableFacet;
  effects: EffectsFacet;
}

/** The facets a layer observed; an absent one was not observable. */
export type Observed = Partial<Facets>;

export interface Difference {
  case: string;
  step: number;
  event: string;
  facet: Facet;
  expected: unknown;
  observed: unknown;
}

export function decisionFacet(decision: HubDecision): DecisionFacet {
  switch (decision.kind) {
    case "refused":
      return { kind: "refused", code: decision.code };
    case "reserved":
      return { kind: "reserved", reservation: decision.reservation };
    case "admitted":
      return { kind: "admitted", invocation: decision.invocation };
    case "settled":
      return {
        kind: "settled",
        state: decision.state,
        evidence: decision.evidence,
      };
    case "released":
      return {
        kind: "released",
        exclusivityStillHeld: decision.exclusivityStillHeld,
      };
    default:
      return { kind: decision.kind };
  }
}

/** Decisions that write to the recovery log when the Hub reaches them. */
const COMMITTING_KINDS = new Set([
  "claimed",
  "reserved",
  "admitted",
  "settled",
  "escalated",
  "abandoned",
]);
/** Operations that write to the recovery log whenever they are accepted. */
const COMMITTING_OPERATIONS = new Set([
  "grant.issue",
  "grant.revoke",
  "lease.release",
]);

/** Whether the model's step committed a decision to the recovery log. */
function commitsDecision(event: HubEvent, decision: HubDecision) {
  if (decision.kind === "refused") return false;
  if (COMMITTING_OPERATIONS.has(event.op)) return true;
  return COMMITTING_KINDS.has(decision.kind);
}

function stateFacet(state: StateSummary): StateFacet {
  return {
    quarantine: state.quarantine,
    grants: state.hosts.map((h) => ({
      host: h.host,
      enabled: h.enabledRevision,
    })),
    lease:
      state.lease === null
        ? null
        : { attempt: state.lease.attempt, host: state.lease.host },
    reservations: state.reservations.map((r) => ({
      id: r.id,
      phase: r.state,
    })),
  };
}

const isOpen = (state: ReservationState) => OPEN_STATES.has(state);

function durableFacet(state: StateSummary): DurableFacet {
  return {
    lease:
      state.lease === null
        ? null
        : {
            attempt: state.lease.attempt,
            host: state.lease.host,
            grantRevision: state.lease.grantRevision,
          },
    reservations: state.reservations.map((r) => ({
      id: r.id,
      state: r.state,
      invocation: r.invocation,
      attempt: r.attempt,
      host: r.host,
      effectKind: r.effectKind,
      grantRevision: r.grantRevision,
      evidence: r.evidence,
    })),
    targetHeldBy: state.reservations.find((r) => isOpen(r.state))?.id ?? null,
  };
}

const total = (
  state: StateSummary,
  pick: (r: StateSummary["reservations"][number]) => number,
) => state.reservations.reduce((sum, r) => sum + pick(r), 0);

function effectsFacet(step: ReplayStep, previous: StateSummary): EffectsFacet {
  const { state } = step;
  return {
    logAppends: commitsDecision(step.event, step.decision) ? 1 : 0,
    receipts:
      total(state, (r) => r.receiptsIssued) -
      total(previous, (r) => r.receiptsIssued),
    handoffs:
      total(state, (r) => r.handoffs) - total(previous, (r) => r.handoffs),
    launches:
      total(state, (r) => r.launches) - total(previous, (r) => r.launches),
  };
}

/** What a layer must still show after a step that changed nothing. */
export const unchangedFrom = (
  previous: StateSummary,
): Pick<Facets, "state" | "durable"> => ({
  state: stateFacet(previous),
  durable: durableFacet(previous),
});

/** What the model says one step must look like, from the step and the state
    before it. */
export function expectedOf(step: ReplayStep, previous: StateSummary): Facets {
  return {
    decision: decisionFacet(step.decision),
    state: stateFacet(step.state),
    durable: durableFacet(step.state),
    effects: effectsFacet(step, previous),
  };
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Every facet the layer observed that differs from the model's. */
export function compareStep(
  caseName: string,
  step: number,
  event: HubEvent,
  expected: Partial<Facets>,
  observed: Observed,
): Difference[] {
  return FACETS.flatMap((facet) => {
    const seen = observed[facet];
    if (seen === undefined) return [];
    const wanted = expected[facet];
    if (same(wanted, seen)) return [];
    return [
      {
        case: caseName,
        step,
        event: event.op,
        facet,
        expected: wanted,
        observed: seen,
      },
    ];
  });
}

/** The model-side difference between a faulty control and its safe case: the
    first step where either facet differs, and which facets differ there. */
export function modelDisagreement(
  control: ReplayCase,
  safe: ReplayCase,
): { step: number; facets: Facet[] } | undefined {
  let previous = safe.initial;
  for (const [index, step] of safe.steps.entries()) {
    const wanted = expectedOf(step, previous);
    const other = control.steps[index];
    if (other === undefined) return { step: index, facets: ["decision"] };
    const seen = expectedOf(
      other,
      control.steps[index - 1]?.state ?? control.initial,
    );
    const facets = FACETS.filter((f) => !same(wanted[f], seen[f]));
    if (facets.length > 0) return { step: index, facets };
    previous = step.state;
  }
  return undefined;
}
