// The contract every replay layer meets, and the engine that replays one case
// through a layer and compares each step with the model.
//
// Every operation of the model has an explicit rule per layer: the layer
// answers it itself (`answered`), the harness performs a host, network, clock
// or peer action and the layer's state must reflect it (`driven`), the layer
// writes the records from the model's previous state because it has no route
// for the operation (`seeded`), or the operation is owed by a named issue
// (`owed`). A case that reaches an owed operation is replayed up to that step
// and reported as partial. A step that no rule covers, a skipped step or a
// case with no replayed step is a failure.

import type { Operation } from "../hub-admission-types.ts";
import type { ReplayCase, ReplayStep } from "./cases.ts";
import {
  type DecisionFacet,
  type Difference,
  type Facet,
  type Facets,
  compareStep,
  expectedOf,
  FACETS,
  type Observed,
} from "./compare.ts";
import type { StateSummary } from "../hub-admission-types.ts";

export type OperationRule =
  | {
      mode: "answered" | "driven" | "seeded";
      /** Facets this layer cannot observe for the operation. */
      unobserved?: readonly Facet[];
    }
  | { mode: "owed"; issue: number; reason: string };

export type OperationTable = Record<Operation, OperationRule>;

export interface Owed {
  issue: number;
  reason: string;
}

/** A model step the layer is held to differently: the model issues a receipt
    that the layer refuses to sign. */
export interface Boundary {
  name: string;
  expected: DecisionFacet;
}

export interface StepContext {
  index: number;
  step: ReplayStep;
  previous: StateSummary;
  rule: Extract<OperationRule, { mode: "answered" | "driven" | "seeded" }>;
  boundary?: Boundary | undefined;
}

export interface Session {
  act(context: StepContext): Promise<Observed>;
  close(): void;
}

export interface ReplaySubject {
  name: string;
  operations: OperationTable;
  /** Owed because of the model's state before the step, never the layer's answer. */
  owedByContext(step: ReplayStep, previous: StateSummary): Owed | undefined;
  boundaryAt?(step: ReplayStep, previous: StateSummary): Boundary | undefined;
  open(replayCase: ReplayCase): Promise<Session>;
}

export interface StepRecord {
  index: number;
  op: Operation;
  expected: Partial<Facets>;
  observed: Observed;
  unobserved: Facet[];
  differences: Difference[];
}

export type RunStatus = "full" | "partial" | "boundary";

export interface SubjectRun {
  subject: string;
  case: string;
  fault: string;
  status: RunStatus;
  total: number;
  replayed: number;
  steps: StepRecord[];
  stopsAt?: {
    step: number;
    operation: Operation;
    issue: number;
    reason: string;
  };
  boundary?: { step: number; name: string };
  problems: string[];
}

const MODES = ["answered", "driven", "seeded", "owed"];

function stepRule(subject: ReplaySubject, step: ReplayStep) {
  const rule = subject.operations[step.event.op] as OperationRule | undefined;
  return rule !== undefined && MODES.includes(rule.mode) ? rule : undefined;
}

function unobservedOf(observed: Observed): Facet[] {
  return FACETS.filter((facet) => observed[facet] === undefined);
}

/** Facets with an expectation that the layer neither observed nor declared
    unobservable. */
function undeclared(
  observed: Observed,
  expected: Partial<Facets>,
  declared: readonly Facet[],
): Facet[] {
  return unobservedOf(observed).filter(
    (facet) => expected[facet] !== undefined && !declared.includes(facet),
  );
}

/** Steps where at least one facet was compared with the model. */
export function comparedSteps(run: SubjectRun): number {
  return run.steps.filter((step) => step.unobserved.length < FACETS.length)
    .length;
}

export function differencesOf(run: SubjectRun): Difference[] {
  return run.steps.flatMap((step) => step.differences);
}

export function firstDifference(run: SubjectRun): Difference | undefined {
  return differencesOf(run)[0];
}

/** Replay one case through a layer and compare every replayed step. */
export async function replayCase(
  subject: ReplaySubject,
  replayCase: ReplayCase,
): Promise<SubjectRun> {
  const run: SubjectRun = {
    subject: subject.name,
    case: replayCase.name,
    fault: replayCase.fault,
    status: "full",
    total: replayCase.steps.length,
    replayed: 0,
    steps: [],
    problems: [],
  };
  const session = await subject.open(replayCase);
  try {
    let previous = replayCase.initial;
    for (const [index, step] of replayCase.steps.entries()) {
      const rule = stepRule(subject, step);
      if (rule === undefined) {
        run.problems.push(
          `${replayCase.name} step ${index}: ${subject.name} has no rule for ${step.event.op}`,
        );
        break;
      }
      const owed =
        rule.mode === "owed" ? rule : subject.owedByContext(step, previous);
      if (owed !== undefined) {
        run.status = "partial";
        run.stopsAt = { step: index, operation: step.event.op, ...owed };
        break;
      }
      if (rule.mode === "owed") break;
      const boundary = subject.boundaryAt?.(step, previous);
      const context: StepContext = { index, step, previous, rule, boundary };
      const observed = await session.act(context);
      const expected: Partial<Facets> = boundary
        ? { decision: boundary.expected }
        : expectedOf(step, previous);
      run.steps.push({
        index,
        op: step.event.op,
        expected,
        observed,
        unobserved: unobservedOf(observed),
        differences: compareStep(
          replayCase.name,
          index,
          step.event,
          expected,
          observed,
        ),
      });
      run.replayed += 1;
      run.problems.push(
        ...undeclared(observed, expected, rule.unobserved ?? []).map(
          (facet) =>
            `${replayCase.name} step ${index}: ${subject.name} observed no ${facet} for ${step.event.op}, and its rule does not say so`,
        ),
      );
      if (boundary) {
        run.status = "boundary";
        run.boundary = { step: index, name: boundary.name };
        break;
      }
      previous = step.state;
    }
  } finally {
    session.close();
  }
  accountFor(run);
  return run;
}

/** Every step is replayed, owed or past a boundary; none is skipped. */
function accountFor(run: SubjectRun) {
  if (run.problems.length > 0) return;
  if (run.replayed === 0)
    run.problems.push(`${run.case}: no step was replayed by ${run.subject}`);
  const rest = run.total - run.replayed;
  if (run.status === "full" && rest !== 0)
    run.problems.push(`${run.case}: ${rest} steps skipped by ${run.subject}`);
}
