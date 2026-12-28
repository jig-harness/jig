import {
  type JOURNAL_ENTRIES,
  type HostSummary,
  type LeaseSummary,
  type HubDecision,
  type HubEvent,
  type Operation,
  type EffectKind,
  type HubScenario,
  type HubStep,
  type ReservationState,
  type ReservationSummary,
  type SettlementEvidence,
  type StateSummary,
  OPEN_STATES,
  TERMINAL_STATES,
  UNADMITTED_STATES,
} from "./hub-admission-types.ts";
import {
  applyStep,
  fromSummary,
  type ModelState,
  noHeldModel,
  toSummary,
  type Transition,
} from "./hub-admission-model.ts";

// ---------------------------------------------------------------------------
// Safety facts, checked on every recorded step independently of Lean.

export type SafetyRule =
  | "admission-authority"
  | "one-admission-per-reservation"
  | "one-invocation-id"
  | "refusal-leaves-state"
  | "one-exclusivity-holder"
  | "one-unsettled-effect"
  | "open-reservation-retained"
  | "no-bare-read-settlement"
  | "absent-settlement-backed"
  | "settlement-requires-handoff"
  | "settled-outcome-immutable"
  | "settled-state-matches"
  | "one-receipt-one-handoff"
  | "recorded-counts-match"
  | "admission-audited"
  | "evidence-invocation-binding"
  | "evidence-kind"
  | "lease-binding"
  | "reconcile-binding"
  | "reserve-exclusivity"
  | "claim-exclusivity"
  | "action-prerequisites"
  | "launch-start-evidence"
  | "authoritative-absence-consistent"
  | "transition-matches";

export interface Violation {
  rule: SafetyRule;
  step: number;
  detail: string;
}

type Finding = [SafetyRule, string];

/** Attempts holding exclusivity: the lease's and every unsettled effect's. */
export function holders(state: StateSummary): Set<number> {
  const result = new Set<number>();
  if (state.lease !== null) result.add(state.lease.attempt);
  for (const r of state.reservations) {
    if (OPEN_STATES.has(r.state)) result.add(r.attempt);
  }
  return result;
}

/** What the recorded history did to one reservation, counted from accepted
    decisions and events rather than read from the state summary. */
interface Tally {
  admissions: number;
  receipts: number;
  handoffs: number;
  launches: number;
  launchStarted: boolean;
  burned: boolean;
  fenced: boolean;
  senderExcluded: boolean;
  destinationExcluded: boolean;
  authoritativeAbsent: boolean;
  authoritativeApplied: boolean;
  launchExited: boolean;
  reply: boolean;
  packet: boolean;
  ready: boolean;
  dead: boolean;
  journal: (typeof JOURNAL_ENTRIES)[number];
  state: ReservationState;
  invocation: number | null;
  attempt: number | null;
  host: number | null;
  lease: number | null;
  effectKind: EffectKind | null;
}

function emptyTally(): Tally {
  return {
    admissions: 0,
    receipts: 0,
    handoffs: 0,
    launches: 0,
    launchStarted: false,
    burned: false,
    fenced: false,
    senderExcluded: false,
    destinationExcluded: false,
    authoritativeAbsent: false,
    authoritativeApplied: false,
    launchExited: false,
    reply: false,
    packet: false,
    ready: false,
    dead: false,
    journal: "undecided",
    state: "free",
    invocation: null,
    attempt: null,
    host: null,
    lease: null,
    effectKind: null,
  };
}

type Tallies = Map<number, Tally>;

function tallyOf(tallies: Tallies, r: number): Tally {
  let found = tallies.get(r);
  if (found === undefined) {
    found = emptyTally();
    tallies.set(r, found);
  }
  return found;
}

function cloneTallies(tallies: Tallies): Tallies {
  return new Map([...tallies.entries()].map(([r, t]) => [r, { ...t }]));
}

/** The kind of proof an accepted settlement rests on, read from the event
    and the administrator's decision. */
function settlementProof(step: HubStep): SettlementEvidence | null {
  const { event, decision } = step;
  if (decision.kind !== "settled") return null;
  if (event.op === "admin.effect.resolve") return decision.evidence;
  if (event.op !== "effect.reconcile") return null;
  const evidence = event.evidence;
  if (
    evidence === undefined ||
    evidence === "launch-started" ||
    evidence === "bare-absence-read" ||
    evidence === "operator-resolved"
  )
    return null;
  return evidence;
}

type RecordHandler = (t: Tally, ev: HubEvent, d: HubDecision) => void;

const RECORD_HANDLERS: Partial<Record<Operation, RecordHandler>> = {
  "effect.consume": (t, _ev, d) => {
    if (d.kind !== "admitted") return;
    t.admissions += 1;
    t.invocation = d.invocation;
    t.state = t.effectKind === "launch" ? "possibly-started" : "possibly-sent";
    t.reply = true;
  },
  "effect.admitted": (t, _ev, d) => {
    if (d.kind !== "receipt-issued") return;
    t.receipts += 1;
    t.reply = false;
    t.packet = true;
  },
  "network.lose-reply": (t) => {
    t.packet = false;
  },
  "host.record-handoff": (t, _ev, d) => {
    if (d.kind !== "handoff-started") return;
    t.handoffs += 1;
    t.journal = "handoff-started";
    t.ready = true;
  },
  "host.burn-unused": (t, _ev, d) => {
    if (d.kind !== "burned-unused") return;
    t.burned = true;
    t.journal = "burned-unused";
    t.ready = false;
  },
  "host.launch": (t, _ev, d) => {
    if (d.kind !== "launched") return;
    t.launches += 1;
    t.ready = false;
  },
  "host.runtime-fence": (t) => {
    t.fenced = true;
    t.ready = false;
  },
  "hub.verify-sender-exclusion": (t) => {
    t.senderExcluded = true;
    t.ready = false;
  },
  "hub.verify-destination-exclusion": (t) => {
    t.destinationExcluded = true;
  },
  "hub.confirm-authoritative-absent": (t) => {
    t.authoritativeAbsent = true;
  },
  "hub.confirm-authoritative-applied": (t) => {
    t.authoritativeApplied = true;
  },
  "effect.reconcile": recordSettled,
  "admin.effect.resolve": recordSettled,
  "effect.escalate": (t, _ev, d) => {
    if (d.kind === "escalated") t.state = "escalated";
  },
  "effect.abandon": (t, _ev, d) => {
    if (d.kind === "abandoned") t.state = "abandoned";
  },
};

function recordSettled(t: Tally, ev: HubEvent, d: HubDecision): void {
  if (d.kind === "launch-started") {
    t.state = "running";
    if (ev.op === "effect.reconcile" && ev.evidence === "launch-started")
      t.launchStarted = true;
    return;
  }
  if (d.kind !== "settled") return;
  t.state = d.state as ReservationState;
  t.ready = false;
  t.reply = false;
  if (ev.op === "effect.reconcile" && ev.evidence === "launch-exited")
    t.launchExited = true;
}

function recordReserve(
  tallies: Tallies,
  ev: HubEvent,
  decision: HubDecision,
  before: ModelState,
): void {
  if (decision.kind !== "reserved") return;
  const t = tallyOf(tallies, decision.reservation);
  t.attempt = ev.attempt ?? null;
  t.host = ev.host ?? null;
  t.lease = before.lease?.id ?? null;
  t.effectKind = ev.effectKind ?? null;
  t.state = "reserved";
}

function recordHostCrash(tallies: Tallies, host: number | undefined): void {
  for (const t of tallies.values()) {
    if (t.host !== host) continue;
    t.dead = true;
    t.packet = false;
    t.ready = false;
  }
}

/** Fold one accepted step into the per-reservation tallies. */
function recordStep(tallies: Tallies, step: HubStep, before: ModelState): void {
  const { event, decision } = step;
  if (decision.kind === "refused") return;
  if (event.op === "effect.reserve") {
    recordReserve(tallies, event, decision, before);
    return;
  }
  if (event.op === "hub.crash") {
    for (const t of tallies.values()) t.reply = false;
    return;
  }
  if (event.op === "host.crash") {
    recordHostCrash(tallies, event.host);
    return;
  }
  const r = event.reservation;
  if (r === undefined) return;
  RECORD_HANDLERS[event.op]?.(tallyOf(tallies, r), event, decision);
}

/** What each accepted settlement proof needs, read from the counted history. */
const BACKED: Record<SettlementEvidence, (t: Tally) => boolean> = {
  "confirmed-applied": (t) =>
    t.effectKind === "external-write" &&
    t.receipts >= 1 &&
    t.handoffs >= 1 &&
    t.launches === 0 &&
    t.journal === "handoff-started",
  "definite-refusal": (t) =>
    t.receipts >= 1 &&
    t.handoffs >= 1 &&
    t.launches === 0 &&
    t.journal === "handoff-started",
  "launch-exited": (t) =>
    t.effectKind === "launch" &&
    t.launches >= 1 &&
    t.handoffs >= 1 &&
    t.journal === "handoff-started" &&
    t.launchStarted &&
    t.launchExited,
  "local-burn-attestation": (t) =>
    t.burned &&
    t.handoffs === 0 &&
    t.launches === 0 &&
    t.journal === "burned-unused",
  "runtime-fence": (t) =>
    t.effectKind === "launch" && t.fenced && t.launches === 0,
  "destination-fenced-guarantee": (t) =>
    t.effectKind === "external-write" &&
    t.destinationExcluded &&
    t.authoritativeAbsent &&
    t.launches === 0,
  "applied-evidence": (t) => t.authoritativeApplied && t.handoffs >= 1,
  "sender-and-destination-exclusion": (t) =>
    t.effectKind === "external-write" &&
    t.launches === 0 &&
    t.senderExcluded &&
    t.destinationExcluded &&
    t.authoritativeAbsent,
};

/** Why the previous derived state gave no authority to admit `r`, or null. */
function hostOf(hosts: HostSummary[], host: number): HostSummary | undefined {
  return hosts.find((h) => h.host === host);
}

function enabledOf(hosts: HostSummary[], host: number): number | null {
  return hostOf(hosts, host)?.enabledRevision ?? null;
}

function incarnationOf(hosts: HostSummary[], host: number): number | null {
  return hostOf(hosts, host)?.incarnation ?? null;
}

function missingAuthority(prev: StateSummary, r: number): string | null {
  const res = prev.reservations.find((x) => x.id === r);
  if (res?.state !== "reserved") return `reservation ${r} not reserved`;
  if (enabledOf(prev.hosts, res.host) !== res.grantRevision)
    return `reservation ${r} revision`;
  if (incarnationOf(prev.hosts, res.host) !== res.incarnation)
    return `reservation ${r} incarnation`;
  if (prev.quarantine) return `reservation ${r} quarantine`;
  const lease = prev.lease;
  if (lease === null) return `reservation ${r} lease`;
  if (lease.id !== res.lease) return `reservation ${r} lease`;
  if (lease.attempt !== res.attempt) return `reservation ${r} lease`;
  if (enabledOf(prev.hosts, lease.host) !== lease.grantRevision)
    return `reservation ${r} lease revision`;
  return null;
}

interface StepContext {
  /** The state derived from the history up to this step. */
  prev: StateSummary;
  /** The recorded state before this step. */
  recordedPrev: StateSummary;
  step: HubStep;
  /** Tallies including this step. */
  tallies: Tallies;
  /** Tallies before this step. */
  priorTallies: Tallies;
  /** The decision and next state the real model defines. */
  expected: Transition;
  /** Invocations already admitted, keyed to their reservation. */
  invocations: Map<number, number>;
}

type StepCheck = (ctx: StepContext) => Finding[];

const checkAdmission: StepCheck = ({ prev, step, tallies, invocations }) => {
  const r = step.event.reservation;
  if (step.decision.kind !== "admitted" || r === undefined) return [];
  const found: Finding[] = [];
  const missing = missingAuthority(prev, r);
  if (missing !== null) found.push(["admission-authority", missing]);
  if ((tallies.get(r)?.admissions ?? 0) > 1) {
    found.push(["one-admission-per-reservation", `reservation ${r}`]);
  }
  const inv = step.decision.invocation;
  const owner = invocations.get(inv);
  if (owner !== undefined && owner !== r)
    found.push(["one-invocation-id", `invocation ${inv}`]);
  invocations.set(inv, r);
  return found;
};

const checkClaim: StepCheck = ({ prev, step }) => {
  if (step.decision.kind !== "claimed") return [];
  const event = step.event;
  const found: Finding[] = [];
  if (prev.quarantine)
    found.push(["claim-exclusivity", "claimed during quarantine"]);
  if (prev.lease !== null)
    found.push(["claim-exclusivity", "lease already live"]);
  if (!noHeldModel(fromSummary(prev)))
    found.push(["claim-exclusivity", "exclusivity held"]);
  const host = prev.hosts.find((h) => h.host === event.host);
  if ((host?.enabledRevision ?? null) !== event.grantRevision)
    found.push(["admission-authority", "claim revision"]);
  return found;
};

const checkReserve: StepCheck = ({ prev, step }) => {
  if (step.decision.kind !== "reserved") return [];
  return noHeldModel(fromSummary(prev))
    ? []
    : [["reserve-exclusivity", `reservation ${step.decision.reservation}`]];
};

const checkRefusal: StepCheck = ({ recordedPrev, step }) =>
  step.decision.kind === "refused" &&
  !Bun.deepEquals(recordedPrev, step.state, true)
    ? [["refusal-leaves-state", step.decision.code]]
    : [];

const checkBareRead: StepCheck = ({ step }) =>
  step.event.evidence === "bare-absence-read" &&
  step.decision.kind !== "refused"
    ? [["no-bare-read-settlement", step.decision.kind]]
    : [];

const checkSettlementHandoff: StepCheck = ({ step, priorTallies }) => {
  const decision = step.decision;
  const r = step.event.reservation;
  if (decision.kind !== "settled" || r === undefined) return [];
  const needsHandoff =
    decision.state === "confirmed-applied" ||
    decision.state === "definite-refusal" ||
    decision.evidence === "applied-evidence";
  return needsHandoff && (priorTallies.get(r)?.handoffs ?? 0) === 0
    ? [["settlement-requires-handoff", `reservation ${r}`]]
    : [];
};

const checkAbsent: StepCheck = ({ step, tallies }) => {
  const decision = step.decision;
  if (decision.kind !== "settled") return [];
  const r = step.event.reservation;
  if (r === undefined) return [];
  const proof = settlementProof(step);
  if (proof === null || !BACKED[proof](tallyOf(tallies, r))) {
    return [
      [
        "absent-settlement-backed",
        `reservation ${r} ${proof ?? step.event.evidence ?? decision.evidence}`,
      ],
    ];
  }
  return [];
};

const checkSettledState: StepCheck = ({ step }) => {
  const decision = step.decision;
  if (decision.kind !== "settled") return [];
  const r = step.event.reservation;
  if (r === undefined) return [];
  const row = step.state.reservations.find((x) => x.id === r);
  if (row?.state !== decision.state || row?.evidence !== decision.evidence) {
    return [["settled-state-matches", `reservation ${r}`]];
  }
  return [];
};

const checkSettled: StepCheck = ({ prev, step }) =>
  prev.reservations
    .filter((r) => TERMINAL_STATES.has(r.state))
    .filter((r) => {
      const later = step.state.reservations.find((n) => n.id === r.id);
      return later?.state !== r.state || later?.evidence !== r.evidence;
    })
    .map((r) => ["settled-outcome-immutable", `reservation ${r.id} left`]);

const checkOpenRetained: StepCheck = ({ prev, step }) =>
  prev.reservations
    .filter((r) => OPEN_STATES.has(r.state))
    .filter((r) => {
      const later = step.state.reservations.find((n) => n.id === r.id);
      if (later === undefined || !OPEN_STATES.has(later.state)) {
        return !(
          step.event.reservation === r.id &&
          (step.event.op === "effect.reconcile" ||
            step.event.op === "admin.effect.resolve") &&
          later !== undefined &&
          TERMINAL_STATES.has(later.state)
        );
      }
      return false;
    })
    .map((r) => ["open-reservation-retained", `reservation ${r.id}`]);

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

const BOUND_EVENTS: ReadonlySet<Operation> = new Set([
  "host.runtime-fence",
  "hub.verify-sender-exclusion",
  "hub.verify-destination-exclusion",
  "hub.confirm-authoritative-absent",
  "hub.confirm-authoritative-applied",
  "host.burn-unused",
]);

const checkEvidenceBinding: StepCheck = ({ step, tallies }) => {
  const event = step.event;
  if (!BOUND_EVENTS.has(event.op) || step.decision.kind === "refused")
    return [];
  const r = event.reservation;
  if (r === undefined) return [];
  const t = tallyOf(tallies, r);
  return t.invocation !== null && t.invocation === event.invocation
    ? []
    : [
        [
          "evidence-invocation-binding",
          `reservation ${r} invocation ${event.invocation}`,
        ],
      ];
};

/** The reservation and tally of an accepted reconcile, if this step is one. */
function acceptedReconcile(
  step: HubStep,
  tallies: Tallies,
): { r: number; t: Tally } | null {
  if (step.event.op !== "effect.reconcile") return null;
  if (step.decision.kind === "refused") return null;
  const r = step.event.reservation;
  if (r === undefined) return null;
  return { r, t: tallyOf(tallies, r) };
}

const checkReconcileBinding: StepCheck = ({ step, tallies }) => {
  const found = acceptedReconcile(step, tallies);
  if (found === null) return [];
  const { r, t } = found;
  if (
    t.invocation === step.event.invocation &&
    t.attempt === step.event.attempt
  )
    return [];
  return [
    [
      "reconcile-binding",
      `reservation ${r} invocation ${step.event.invocation} attempt ${step.event.attempt}`,
    ],
  ];
};

const EXTERNAL_PROOFS: ReadonlySet<string> = new Set([
  "confirmed-applied",
  "destination-fenced-guarantee",
]);
const LAUNCH_PROOFS: ReadonlySet<string> = new Set([
  "launch-started",
  "launch-exited",
  "runtime-fence",
]);
const NEVER_PROOFS: ReadonlySet<string> = new Set([
  "bare-absence-read",
  "operator-resolved",
]);

const checkEvidenceKind: StepCheck = ({ step, tallies }) => {
  const found = acceptedReconcile(step, tallies);
  if (found === null) return [];
  const { r, t } = found;
  const kind = t.effectKind;
  const evidence = step.event.evidence;
  if (evidence === undefined) return [];
  const detail: Finding = ["evidence-kind", `reservation ${r} ${evidence}`];
  if (EXTERNAL_PROOFS.has(evidence))
    return kind === "external-write" ? [] : [detail];
  if (LAUNCH_PROOFS.has(evidence)) return kind === "launch" ? [] : [detail];
  if (NEVER_PROOFS.has(evidence)) return [detail];
  return [];
};

function leaseIdentityMatches(lease: LeaseSummary, event: HubEvent): boolean {
  return lease.id === event.leaseId && lease.host === event.host;
}

function leaseAttemptMatches(lease: LeaseSummary, event: HubEvent): boolean {
  return event.op !== "lease.renew" || lease.attempt === event.attempt;
}

const checkLeaseBinding: StepCheck = ({ prev, step }) => {
  if (step.decision.kind === "refused") return [];
  const event = step.event;
  if (event.op !== "lease.renew" && event.op !== "lease.release") return [];
  const lease = prev.lease;
  if (lease === null) return [["lease-binding", "no live lease"]];
  const found: Finding[] = [];
  if (!leaseIdentityMatches(lease, event))
    found.push(["lease-binding", `lease ${event.leaseId}`]);
  if (incarnationOf(prev.hosts, lease.host) !== event.incarnation)
    found.push(["lease-binding", `incarnation ${event.incarnation}`]);
  if (!leaseAttemptMatches(lease, event))
    found.push(["lease-binding", `attempt ${event.attempt}`]);
  return found;
};

function handoffReady(t: Tally): boolean {
  return (
    t.packet &&
    !t.dead &&
    t.journal === "undecided" &&
    !t.fenced &&
    !t.senderExcluded &&
    (t.state === "possibly-sent" || t.state === "possibly-started")
  );
}

function launchReady(t: Tally): boolean {
  return (
    t.effectKind === "launch" &&
    t.state === "possibly-started" &&
    t.ready &&
    !t.fenced &&
    !t.senderExcluded
  );
}

function launchStartReady(t: Tally): boolean {
  return (
    t.effectKind === "launch" &&
    t.journal === "handoff-started" &&
    t.state === "possibly-started" &&
    t.launches >= 1
  );
}

function actionReady(step: HubStep, t: Tally): boolean {
  switch (step.event.op) {
    case "effect.admitted":
      return t.reply;
    case "host.record-handoff":
      return handoffReady(t);
    case "host.launch":
      return launchReady(t);
    case "effect.reconcile":
      return step.event.evidence === "launch-started"
        ? launchStartReady(t)
        : true;
    case "host.burn-unused":
      return (
        t.journal === "undecided" && t.invocation === step.event.invocation
      );
    default:
      return true;
  }
}

const checkActionPrerequisites: StepCheck = ({ step, priorTallies }) => {
  const event = step.event;
  if (step.decision.kind === "refused") return [];
  const r = event.reservation;
  if (r === undefined) return [];
  if (actionReady(step, priorTallies.get(r) ?? emptyTally())) return [];
  return [["action-prerequisites", `reservation ${r} ${event.op}`]];
};

const checkAuthoritativeAbsence: StepCheck = ({ step, priorTallies }) => {
  const event = step.event;
  if (step.decision.kind === "refused") return [];
  const r = event.reservation;
  if (r === undefined) return [];
  const t = priorTallies.get(r) ?? emptyTally();
  const consistent = t.effectKind === "external-write" && t.launches === 0;
  if (event.op === "hub.confirm-authoritative-absent" && !consistent) {
    return [
      ["authoritative-absence-consistent", `reservation ${r} after launch`],
    ];
  }
  if (
    event.op === "admin.effect.resolve" &&
    event.decision === "absent" &&
    !(
      consistent &&
      t.senderExcluded &&
      t.destinationExcluded &&
      t.authoritativeAbsent
    )
  ) {
    return [
      [
        "authoritative-absence-consistent",
        `reservation ${r} absent after launch`,
      ],
    ];
  }
  return [];
};

const checkLaunchStartEvidence: StepCheck = ({ step, priorTallies }) => {
  if (
    step.event.op !== "effect.reconcile" ||
    step.event.evidence !== "launch-exited" ||
    step.decision.kind !== "settled"
  )
    return [];
  const r = step.event.reservation;
  if (r === undefined) return [];
  const t = priorTallies.get(r) ?? emptyTally();
  if (t.launchStarted && t.state === "running") return [];
  return [
    ["launch-start-evidence", `reservation ${r} exited without start evidence`],
  ];
};

/** Cross-check: the model's counters and audit flag agree with the counted
    history. */
function crossCheck(r: ReservationSummary, t: Tally): Finding[] {
  const found: Finding[] = [];
  const counted = [t.receipts, t.handoffs, t.launches];
  const recorded = [r.receiptsIssued, r.handoffs, r.launches];
  if (!Bun.deepEquals(counted, recorded)) {
    found.push(["recorded-counts-match", `reservation ${r.id}`]);
  }
  if (!UNADMITTED_STATES.has(r.state) && !r.auditOk) {
    found.push(["admission-audited", `reservation ${r.id}`]);
  }
  return found;
}

const checkState: StepCheck = ({ step, tallies }) => {
  const state = step.state;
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

const checkTransition: StepCheck = ({ step, expected }) => {
  const found: Finding[] = [];
  if (!Bun.deepEquals(step.decision, expected.decision, true)) {
    found.push(["transition-matches", "decision"]);
  }
  if (!Bun.deepEquals(step.state, toSummary(expected.model), true)) {
    found.push(["transition-matches", "state"]);
  }
  return found;
};

const STEP_CHECKS: readonly StepCheck[] = [
  checkAdmission,
  checkClaim,
  checkReserve,
  checkRefusal,
  checkBareRead,
  checkSettlementHandoff,
  checkAbsent,
  checkSettledState,
  checkSettled,
  checkOpenRetained,
  checkCounts,
  checkEvidenceBinding,
  checkReconcileBinding,
  checkEvidenceKind,
  checkLeaseBinding,
  checkActionPrerequisites,
  checkAuthoritativeAbsence,
  checkLaunchStartEvidence,
  checkState,
  checkTransition,
];

/** Every safety fact a recorded history breaks, in step order. */
export function safetyViolations(scenario: HubScenario): Violation[] {
  const tallies: Tallies = new Map();
  const invocations = new Map<number, number>();
  const found: Violation[] = [];
  let recordedPrev = scenario.initial;
  let mirror = fromSummary(scenario.initial);
  scenario.steps.forEach((step, index) => {
    const before = mirror;
    const expected = applyStep(mirror, step.event);
    const priorTallies = cloneTallies(tallies);
    recordStep(tallies, step, before);
    const ctx: StepContext = {
      prev: toSummary(before),
      recordedPrev,
      step,
      tallies,
      priorTallies,
      expected,
      invocations,
    };
    for (const check of STEP_CHECKS) {
      for (const [rule, detail] of check(ctx)) {
        found.push({ rule, step: index, detail });
      }
    }
    recordedPrev = step.state;
    mirror = expected.model;
  });
  return found;
}
