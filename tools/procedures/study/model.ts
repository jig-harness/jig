/**
 * What a study came to, as one value both report files are written from. It
 * holds at any time: before a run, after one that was cut short, and before
 * anybody graded. It quotes no finding.
 *
 * Ordinary, incident and control cases are counted apart, and so are cases
 * whose run is on record and those that only simulate one. The verdict comes
 * from ordinary pairs alone.
 */
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import type { Facts } from "../store/facts.ts";
import { type AttemptRow, deriveRetries, type Retry } from "../store/pairs.ts";
import type { StudyCase } from "../store/records.ts";
import type { RunLog } from "./execute.ts";
import type { Verdicts } from "./grades.ts";
import type { PacketKey } from "./packet.ts";
import {
  attemptsIn,
  incompletePairs,
  refusedCases,
  settledReport,
  unfinishedCases,
} from "./pairs.ts";
import {
  type Effects,
  type Place,
  scoreItems,
  type Tally,
  tallyObservations,
} from "./score.ts";
import type { Sealed, SealedRun } from "./seal.ts";
import type { Basis, Cohort } from "./select.ts";
import { type Decision, decide, decideOver } from "./verdict.ts";

/** The cases of one procedure that are counted together. */
export interface Group {
  cohort: Cohort;
  basis: Basis;
  cases: number;
  /** Cases with both reports, which everything below is about. */
  complete: number;
  /** Complete pairs that are in no packet, which nobody can have graded. */
  unpacked: number;
  /** Items the grader was given of them, and how many have no grade. */
  items: number;
  ungraded: number;
  effects: Effects;
  /** What was observed, by the reports that say so. It earns nothing. */
  observations: Record<Place, Tally>;
  /** What the judge made of the check's findings, and what it added. */
  judge: { confirm: number; uncertain: number; dismiss: number; added: number };
  /** Only for ordinary cases. */
  decision: Decision | null;
}

export interface IncompletePair {
  case: string;
  cohort: Cohort;
  basis: Basis;
  reasons: string[];
}

export interface ProcedureReport {
  instance: string;
  /** What the study recommends; `basis` says which ordinary pairs decided. */
  decision: Decision & { basis: Basis | null };
  /** Why its run ended before every case was done; `null` when it did not. */
  stopped: string | null;
  changes: number;
  excluded: number;
  groups: Group[];
  incomplete: IncompletePair[];
  /** Incidents without a clean change beside them. */
  unmatched: string[];
  retries: Retry[];
  charges: {
    /** What the provider charged, in micro-dollars, failures included. */
    charged: number;
    /** The part of it that gave no usable report. */
    of_failures: number;
    /** Set aside for requests whose charge is not known yet. */
    held: number;
    /** The most the run was sealed to cost. */
    maximum: number;
  };
  seconds: { check: number; judge: number };
  /** Cases whose later fix the model may have learned. */
  remembered: string[];
}

export interface StudyReport {
  version: 1;
  study: string;
  sealed_at: string;
  as_of: string;
  grading: {
    /** `no-packet` when its words expired before it was graded, so only a copy can be. */
    state: "nothing-to-grade" | "waiting" | "no-packet" | "graded";
    grader: string | null;
    /** A week after the last scheduled case or a stop; `null` before any run or attempt. */
    due: string | null;
    finished_at: string | null;
    /** Whether it was graded by then, or still can be. */
    in_time: boolean | null;
    /** The time spent on the one packet all procedures share. */
    minutes: number | null;
  };
  /** The last day the judge model may know of. */
  model_knowledge_ends: string | null;
  savings: string;
  /** The parts of the study that are not the pilot protocol's, such as `criteria`. */
  departures: string[];
  procedures: ProcedureReport[];
}

/** What the report is made from. */
export interface ReportInput {
  sealed: Sealed;
  facts: Facts;
  cases: readonly StudyCase[];
  /** What the last run says; empty before there is one. */
  logs: readonly RunLog[];
  key: PacketKey | null;
  grades: Verdicts | null;
  /** Whether the packet is there for a grader to read. */
  packet: boolean;
  nowMs: number;
}

const WEEK_MS = 7 * 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

const NO_SAVING =
  "None is claimed. Nothing here measures runner-minutes, and a selection that changed is no saving.";

const sum = (values: readonly (number | null)[]): number =>
  values.reduce((total: number, value) => total + (value ?? 0), 0);

/** Why the run of a procedure ended before every case was done; `null` when it did not. */
function stopOf(
  run: SealedRun | undefined,
  attempts: readonly AttemptRow[],
  log: RunLog | undefined,
): string | null {
  if (run === undefined) return null;
  const left = unfinishedCases(run, attempts, log?.reasons ?? []);
  const [first] = left;
  if (first === undefined) return null;
  const said = log?.reasons.find((one) => one.case === first)?.reason;
  return `${left.length} of ${run.cases.length} cases were not done${said === undefined ? "" : `, ${said}`}`;
}

/** What the judge did with the check's findings over `cases`. */
function judgeOver(
  { sealed, facts }: ReportInput,
  cases: readonly StudyCase[],
): Group["judge"] {
  const said = { confirm: 0, uncertain: 0, dismiss: 0, added: 0 };
  for (const one of cases) {
    const judge = settledReport(facts, sealed.id, one, "judge");
    said.added += judge?.findings.length ?? 0;
    for (const { decision } of judge?.dispositions ?? []) said[decision] += 1;
  }
  return said;
}

function groupOf(
  input: ReportInput,
  cases: readonly StudyCase[],
  incomplete: ReadonlyMap<string, unknown>,
  stopped: string | null,
): Group {
  const { key, grades, sealed } = input;
  const [{ cohort, basis }] = cases as [StudyCase];
  const name = (one: { instance: string; case: string }) =>
    `${one.instance}/${one.case}`;
  const complete = cases.filter((one) => !incomplete.has(name(one)));
  const own = new Set(complete.map(name));
  const observations = (key?.observations ?? []).filter((item) =>
    own.has(name(item)),
  );
  const advice = (key?.recommendations ?? []).filter((item) =>
    own.has(name(item)),
  );
  const items = [...observations, ...advice];
  const graded = new Set(
    [...(grades?.observations ?? []), ...(grades?.recommendations ?? [])].map(
      ({ item }) => item,
    ),
  );
  const packed = new Set(key?.cases.map(name));
  const effects = scoreItems(advice, grades?.recommendations ?? []);
  const measured = {
    stopped,
    complete: complete.length,
    unpacked: complete.filter((one) => !packed.has(name(one))).length,
    ungraded: items.filter(({ item }) => !graded.has(item)).length,
    effects,
  };
  return {
    cohort,
    basis,
    cases: cases.length,
    complete: complete.length,
    unpacked: measured.unpacked,
    items: items.length,
    ungraded: measured.ungraded,
    effects,
    observations: tallyObservations(observations, grades?.observations ?? []),
    judge: judgeOver(input, complete),
    decision:
      cohort === "ordinary"
        ? decide(measured, sealed.plan.study.criteria)
        : null,
  };
}

/** The incomplete pairs with everything that is known of why. */
function incompleteOf(
  cases: readonly StudyCase[],
  reasons: ReadonlyMap<string, string[]>,
  run: SealedRun | undefined,
  log: RunLog | undefined,
): IncompletePair[] {
  return cases.flatMap(({ instance, case: name, cohort, basis }) => {
    const found = reasons.get(`${instance}/${name}`);
    if (found === undefined) return [];
    const sealed = run?.cases.find((one) => one.case === name)?.incomplete;
    const said = log?.reasons.find((one) => one.case === name);
    const more = [sealed, said]
      .filter((one) => one != null)
      .map(({ code, reason }) => `${code}: ${reason}`);
    return [
      { case: name, cohort, basis, reasons: [...new Set([...more, ...found])] },
    ];
  });
}

function chargesOf(
  attempts: readonly AttemptRow[],
  run: SealedRun | undefined,
): ProcedureReport["charges"] {
  const asked = attempts.filter(({ arm }) => arm === "judge");
  return {
    charged: sum(asked.map((one) => one.chargeMicroUsd)),
    of_failures: sum(
      asked
        .filter(({ status }) => status !== "complete")
        .map((one) => one.chargeMicroUsd),
    ),
    held: sum(
      asked
        .filter(({ chargeState }) => chargeState === "unresolved")
        .map((one) => one.reservedMicroUsd),
    ),
    maximum: run?.maximum_micros ?? 0,
  };
}

/** The cases whose head the model may have seen followed up: all of them while nobody says what it knows. */
function rememberedIn(
  cases: readonly StudyCase[],
  knowledgeEnds: string | null,
): string[] {
  const end =
    knowledgeEnds === null
      ? Number.POSITIVE_INFINITY
      : parseMs(`${knowledgeEnds}T00:00:00Z`) + DAY_MS;
  return cases
    .filter(({ headCommitTime }) => parseMs(headCommitTime) < end)
    .map((one) => one.case);
}

/** The groups of `cases`, ordinary ones first. */
function groupsOf(
  input: ReportInput,
  cases: readonly StudyCase[],
  reasons: ReadonlyMap<string, string[]>,
  stopped: string | null,
): Group[] {
  const order: Cohort[] = ["ordinary", "incident", "control"];
  return [
    ...Map.groupBy(cases, ({ cohort, basis }) => `${cohort} ${basis}`).values(),
  ]
    .map((group) => groupOf(input, group, reasons, stopped))
    .sort((a, b) => order.indexOf(a.cohort) - order.indexOf(b.cohort));
}

function procedureReport(
  input: ReportInput,
  { instance, counts, unmatched }: Sealed["plan"]["selections"][number],
  reasons: ReadonlyMap<string, string[]>,
): ProcedureReport {
  const { sealed, logs } = input;
  const cases = input.cases.filter((one) => one.instance === instance);
  const run = sealed.runs.find((one) => one.instance === instance);
  const log = logs.find((one) => one.instance === instance);
  const attempts = attemptsIn(input.facts, sealed.id, instance);
  const stopped = stopOf(run, attempts, log);
  const groups = groupsOf(input, cases, reasons, stopped);
  const decision = decideOver(
    groups
      .filter(({ cohort }) => cohort === "ordinary")
      .map((group) => ({ ...group, stopped })),
    sealed.plan.study.criteria,
  );
  const none: ProcedureReport["decision"] = {
    verdict: "collect-evidence",
    rule: 1,
    reasons: ["there is no ordinary case"],
    basis: null,
  };
  const seconds = (arm: AttemptRow["arm"]) =>
    sum(attempts.filter((one) => one.arm === arm).map((one) => one.elapsedMs)) /
    1_000;
  return {
    instance,
    decision: decision ?? none,
    stopped,
    changes: counts.changes,
    excluded: counts.excluded,
    groups,
    incomplete: incompleteOf(cases, reasons, run, log),
    unmatched,
    retries: deriveRetries(attempts),
    charges: chargesOf(attempts, run),
    seconds: { check: seconds("check"), judge: seconds("judge") },
    remembered: rememberedIn(cases, sealed.plan.study.model_knowledge_ends),
  };
}

/** Who grades, by when, and whether that was or can still be in time. The week starts with the last scheduled case, a stop, or a case the run log alone ends. */
function gradingOf({
  sealed,
  facts,
  logs,
  key,
  grades,
  packet,
  nowMs,
}: ReportInput): StudyReport["grading"] {
  const settled = facts.settlements
    .filter(({ study, number }) => study === sealed.id && number === 1)
    .map(({ finishedAt }) => parseMs(finishedAt));
  const stopped = logs.flatMap((log) => {
    const run = sealed.runs.find((one) => one.instance === log.instance);
    if (run === undefined) return [];
    const attempts = attemptsIn(facts, sealed.id, log.instance);
    const ends =
      stopOf(run, attempts, log) !== null ||
      refusedCases(run, attempts, log.reasons).length > 0;
    return ends ? [parseMs(log.finished_at)] : [];
  });
  const ended = [...settled, ...stopped].filter(Number.isFinite);
  const due = ended.length === 0 ? null : Math.max(...ended) + WEEK_MS;
  const items =
    (key?.observations.length ?? 0) + (key?.recommendations.length ?? 0);
  const at = grades === null ? nowMs : parseMs(grades.finished_at);
  const open = packet ? "waiting" : "no-packet";
  const waiting = items === 0 ? "nothing-to-grade" : open;
  return {
    state: grades === null ? waiting : "graded",
    grader: sealed.plan.study.grader,
    due: due === null ? null : isoFromMs(due),
    finished_at: grades?.finished_at ?? null,
    in_time: due === null ? null : at <= due,
    minutes: grades?.minutes ?? null,
  };
}

/** Everything the study can say now. */
export function studyReport(given: ReportInput): StudyReport {
  const { sealed, facts, nowMs, key } = given;
  // Grades of another packet than the key's say nothing of its items.
  const own = given.grades?.packet === key?.packet;
  const input = { ...given, grades: own ? given.grades : null };
  const reasons = incompletePairs(facts, sealed.id);
  return {
    version: 1,
    study: sealed.id,
    sealed_at: sealed.sealed_at,
    as_of: isoFromMs(nowMs),
    grading: gradingOf(input),
    model_knowledge_ends: sealed.plan.study.model_knowledge_ends,
    savings: NO_SAVING,
    departures: sealed.plan.departures,
    procedures: sealed.plan.selections.map((selection) =>
      procedureReport(input, selection, reasons),
    ),
  };
}
