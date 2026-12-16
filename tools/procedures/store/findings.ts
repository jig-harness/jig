/**
 * Findings, derived. An observation is a finding a settled attempt
 * reported; every other fact about a finding is a decision, an intervention
 * or a recheck. Status folds those events sorted by (evidence time, rank,
 * id) and ignores events after the as-of instant, so the order they were
 * delivered in never matters. Novelty is separate from status.
 *
 * Presence (an observation, a recheck that finds the cause) ranks after
 * absence (a recheck that passes), whichever intervention each follows, so at
 * equal times presence wins.
 */
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import type { Facts, InterventionFact, StoredFinding } from "./facts.ts";
import { findingId, normalizeCause, normalizeScope } from "./identity.ts";
import { readRecheck } from "./outcomes.ts";
import type { DispositionRecord, StudyCase } from "./records.ts";

export type Status =
  | "outstanding"
  | "rejected"
  | "awaiting-recheck"
  | "resolved"
  | "reopened";
export type Novelty = "new" | "changed" | "recurring" | "carried";

export interface Observation {
  finding: string;
  study: string;
  instance: string;
  case: string;
  arm: "check" | "judge";
  number: number;
  local: string;
  timeMs: number;
  sealedAtMs: number;
  finishedAt: string;
  cohort: StudyCase["cohort"];
  scope: string;
  cause: string;
  signature: string;
  raw: StoredFinding;
}

export interface FindingRow {
  id: string;
  instance: string | null;
  scope: string | null;
  cause: string | null;
  kind: string | null;
  status: Status;
  novelty: Novelty | null;
  claimDigest: string | null;
  recommendationDigest: string | null;
  claim: string | null;
  recommendation: string | null;
  observations: number;
  /** The kinds of case that showed it. */
  cohorts: StudyCase["cohort"][];
  /** Where each observation was made and the manifest inputs it cites. */
  evidence: {
    study: string;
    case: string;
    arm: "check" | "judge";
    number: number;
    cohort: StudyCase["cohort"];
    inputs: string[];
  }[];
  firstSeen: string | null;
  lastSeen: string | null;
  /** The decision that stands; none once it was revisited or the cause came back. */
  decision: Decision | null;
  /** Every decision ever made, oldest first, so no reason is lost. */
  decisions: Decision[];
  /** When a decision's condition for revisiting was met, oldest first. */
  revisits: { metAt: string; evidence: string[] }[];
  /** Cases that showed the cause again in an attempt that ended after the decision. */
  recurrencesSinceDecision: number;
  interventions: string[];
}

export interface Decision {
  decision: DispositionRecord["decision"];
  reason: string;
  date: string;
  revisit: string;
}

interface Event {
  timeMs: number;
  /** At one instant: what a person did (0), then a pass (1), then presence (2). */
  rank: number;
  id: string;
  apply: (state: State) => void;
}

interface State {
  status: Status;
  decision: DispositionRecord | null;
  /** The latest intervention, the only one whose recheck can resolve; none once the cause came back. */
  intervention: string | null;
}

/** The status of a finding that is neither rejected nor resolved. */
const unsettled = (state: State): Status =>
  state.intervention === null ? "outstanding" : "awaiting-recheck";

/**
 * The cause was seen after a change meant to remove it: the change did not, or
 * did not for long, so it can settle nothing any more. A finding a person
 * rejected stays rejected.
 */
function comeBack(state: State): void {
  state.intervention = null;
  if (state.status === "rejected") return;
  state.status = "reopened";
  state.decision = null;
}

export function observationsOf(facts: Facts): Observation[] {
  const cases = new Map<string, { item: StudyCase; sealedAtMs: number }>();
  for (const { id, sealedAtMs, record } of facts.studies)
    for (const item of record.cases)
      cases.set(`${id}|${item.instance}|${item.case}`, { item, sealedAtMs });
  const out: Observation[] = [];
  for (const settlement of facts.settlements) {
    const studied = cases.get(
      `${settlement.study}|${settlement.instance}|${settlement.case}`,
    );
    if (studied === undefined) continue;
    for (const raw of settlement.findings) {
      out.push({
        finding: findingId(
          facts.repository,
          settlement.instance,
          raw.scope,
          raw.cause,
        ),
        study: settlement.study,
        instance: settlement.instance,
        case: settlement.case,
        arm: settlement.arm,
        number: settlement.number,
        local: raw.id,
        timeMs: parseMs(studied.item.headCommitTime),
        sealedAtMs: studied.sealedAtMs,
        finishedAt: settlement.finishedAt,
        cohort: studied.item.cohort,
        scope: normalizeScope(raw.scope),
        cause: normalizeCause(raw.cause),
        signature: [raw.kind, raw.claimDigest, raw.recommendationDigest].join(
          "|",
        ),
        raw,
      });
    }
  }
  return out;
}

function eventsFor(
  id: string,
  facts: Facts,
  observations: readonly Observation[],
  scope: string | null,
): Event[] {
  const events: Event[] = [];
  // A control case may be made up, so it says nothing of the repository now.
  for (const item of observations.filter(
    (obs) => obs.finding === id && obs.cohort !== "control",
  ))
    events.push({
      timeMs: item.timeMs,
      rank: 2,
      id: `obs:${item.study}|${item.instance}|${item.case}|${item.arm}|${item.number}|${item.local}`,
      apply: (state) => {
        // Ordered by its case's head commit: made after the change, or not.
        if (state.intervention !== null) comeBack(state);
      },
    });
  for (const item of facts.dispositions.filter((disp) => disp.finding === id))
    events.push({
      timeMs: parseMs(item.date),
      rank: 0,
      id: `disp:${item.id}`,
      apply: (state) => {
        if (state.status === "resolved") return;
        state.decision = item;
        if (item.decision === "rejected") state.status = "rejected";
        else if (state.status === "rejected") state.status = unsettled(state);
      },
    });
  for (const item of facts.revisits.filter((rev) => rev.finding === id))
    events.push({
      timeMs: parseMs(item.metAt),
      rank: 0,
      id: `revisit:${item.id}`,
      apply: (state) => {
        if (state.status !== "rejected") return;
        state.status = unsettled(state);
        state.decision = null;
      },
    });
  for (const fact of facts.interventions.filter(
    (entry) => entry.record.finding === id,
  )) {
    events.push({
      timeMs: fact.intervention.atMs,
      rank: 0,
      id: `intervention:${fact.key}`,
      apply: (state) => {
        state.intervention = fact.key;
        if (state.status !== "resolved" && state.status !== "rejected")
          state.status = "awaiting-recheck";
      },
    });
    events.push(...recheckEvents(fact, facts, scope));
  }
  return events;
}

function recheckEvents(
  fact: InterventionFact,
  facts: Facts,
  scope: string | null,
): Event[] {
  const events: Event[] = [];
  for (const item of facts.rechecks.filter(
    (entry) => entry.intervention === fact.key,
  )) {
    const { effect } = readRecheck(fact, item, scope);
    if (effect === "none") continue;
    const timeMs = parseMs(item.at);
    events.push({
      timeMs,
      rank: effect === "resolves" ? 1 : 2,
      id: `recheck:${item.id}`,
      apply: (state) => {
        const latest = state.intervention === fact.key;
        if (effect === "resolves") {
          if (latest && state.status !== "rejected") state.status = "resolved";
        } else if (latest || state.status === "resolved") comeBack(state);
      },
    });
  }
  return events;
}

function fold(events: Event[]): State {
  const state: State = {
    status: "outstanding",
    decision: null,
    intervention: null,
  };
  events.sort((a, b) =>
    a.timeMs !== b.timeMs
      ? a.timeMs - b.timeMs
      : a.rank !== b.rank
        ? a.rank - b.rank
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0,
  );
  for (const event of events) event.apply(state);
  return state;
}

/** Studies that ran for an instance, oldest first by seal time then id. */
function ranStudies(facts: Facts, instance: string): string[] {
  const ran = new Set(
    facts.settlements
      .filter((item) => item.instance === instance)
      .map((item) => item.study),
  );
  return facts.studies
    .filter((study) => ran.has(study.id))
    .sort((a, b) => a.sealedAtMs - b.sealedAtMs || (a.id < b.id ? -1 : 1))
    .map((study) => study.id);
}

function noveltyOf(
  facts: Facts,
  instance: string,
  seen: readonly Observation[],
): Novelty | null {
  const order = ranStudies(facts, instance);
  const latest = order.at(-1);
  if (latest === undefined) return null;
  const signatures = (study: string) =>
    [
      ...new Set(
        seen.filter((obs) => obs.study === study).map((obs) => obs.signature),
      ),
    ]
      .sort()
      .join(";");
  const sawLatest = seen.some((obs) => obs.study === latest);
  if (!sawLatest) return "carried";
  const previous = order
    .slice(0, -1)
    .reverse()
    .find((study) => seen.some((obs) => obs.study === study));
  if (previous === undefined) return "new";
  return signatures(previous) === signatures(latest) ? "recurring" : "changed";
}

/** Compare two lists of the same shape, the first difference deciding. */
function compareKeys(
  a: readonly (string | number)[],
  b: readonly (string | number)[],
): number {
  for (const [index, left] of a.entries()) {
    const right = b[index] ?? "";
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

/**
 * The observation a finding is shown by: the latest study's, as novelty reads
 * it, then the latest evidence. The rest of the key only makes the choice the
 * same on every read.
 */
function latestOf(seen: readonly Observation[]): Observation | undefined {
  const key = (obs: Observation) => [
    obs.sealedAtMs,
    obs.study,
    obs.timeMs,
    obs.finishedAt,
    obs.case,
    obs.arm,
    obs.number,
    obs.local,
  ];
  return [...seen].sort((a, b) => compareKeys(key(a), key(b))).at(-1);
}

const decisionOf = (item: DispositionRecord): Decision => ({
  decision: item.decision,
  reason: item.reason,
  date: item.date,
  revisit: item.revisit,
});

/**
 * The cases, each once per study, whose attempt saw the cause after a
 * decision. When it was seen is what counts, not the age of the case: a study
 * may look back over commits older than every decision.
 */
function seenSince(
  seen: readonly Observation[],
  decided: string | undefined,
): number {
  if (decided === undefined) return 0;
  return new Set(
    seen
      .filter((obs) => obs.finishedAt > decided)
      .map((obs) => JSON.stringify([obs.study, obs.case])),
  ).size;
}

/** Every finding any fact mentions, with its status and novelty. */
export function deriveFindings(
  facts: Facts,
  observations: readonly Observation[],
): FindingRow[] {
  const ids = new Set<string>([
    ...observations.map((obs) => obs.finding),
    ...facts.dispositions.map((item) => item.finding),
    ...facts.revisits.map((item) => item.finding),
    ...facts.interventions.map((item) => item.record.finding),
  ]);
  const rows = [...ids].map((id): FindingRow => {
    const seen = observations.filter((obs) => obs.finding === id);
    const latest = latestOf(seen);
    const state = fold(
      eventsFor(id, facts, observations, latest?.scope ?? null),
    );
    const times = seen.map((obs) => obs.timeMs);
    const text = (digest: string | undefined) =>
      latest === undefined || digest === undefined
        ? null
        : facts.text(latest.study, digest);
    return {
      id,
      instance: latest?.instance ?? null,
      scope: latest?.scope ?? null,
      cause: latest?.cause ?? null,
      kind: latest?.raw.kind ?? null,
      status: state.status,
      novelty:
        latest === undefined ? null : noveltyOf(facts, latest.instance, seen),
      claimDigest: latest?.raw.claimDigest ?? null,
      recommendationDigest: latest?.raw.recommendationDigest ?? null,
      claim: text(latest?.raw.claimDigest),
      recommendation: text(latest?.raw.recommendationDigest),
      observations: seen.length,
      cohorts: [...new Set(seen.map((obs) => obs.cohort))].sort(),
      evidence: seen.map((obs) => ({
        study: obs.study,
        case: obs.case,
        arm: obs.arm,
        number: obs.number,
        cohort: obs.cohort,
        inputs: obs.raw.evidence,
      })),
      firstSeen: times.length === 0 ? null : isoFromMs(Math.min(...times)),
      lastSeen: times.length === 0 ? null : isoFromMs(Math.max(...times)),
      decision: state.decision === null ? null : decisionOf(state.decision),
      decisions: facts.dispositions
        .filter((item) => item.finding === id)
        .sort((a, b) => (a.date < b.date ? -1 : 1))
        .map(decisionOf),
      revisits: facts.revisits
        .filter((item) => item.finding === id)
        .map(({ metAt, evidence }) => ({ metAt, evidence }))
        .sort((a, b) => (a.metAt < b.metAt ? -1 : 1)),
      recurrencesSinceDecision: seenSince(seen, state.decision?.date),
      interventions: facts.interventions
        .filter((item) => item.record.finding === id)
        .map((item) => item.key)
        .sort(),
    };
  });
  return rows.sort((a, b) =>
    `${a.instance}|${a.scope}|${a.cause}|${a.id}` <
    `${b.instance}|${b.scope}|${b.cause}|${b.id}`
      ? -1
      : 1,
  );
}

/** The normalized scope each observed finding was last seen with. */
export function findingScopes(
  observations: readonly Observation[],
): Map<string, string> {
  const scopes = new Map<string, string>();
  for (const id of new Set(observations.map((obs) => obs.finding))) {
    const latest = latestOf(observations.filter((obs) => obs.finding === id));
    if (latest !== undefined) scopes.set(id, latest.scope);
  }
  return scopes;
}
