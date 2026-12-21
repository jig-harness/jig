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

import type { Operation, StateSummary } from "../hub-admission-types.ts";
import type { AliasTable } from "./aliases.ts";
import { type ReplayCase, ReplayCaseError, type ReplayStep } from "./cases.ts";
import {
  type Difference,
  type Facet,
  type Facets,
  compareStep,
  expectedOf,
  FACETS,
  type Observed,
  unchangedFrom,
} from "./compare.ts";
import {
  type FieldGap,
  fieldProblems,
  type Projection,
  withoutFields,
} from "./fields.ts";

export type OperationRule =
  | {
      mode: "answered" | "driven" | "seeded";
      /** Facets this layer cannot observe for the operation. */
      unobserved?: readonly Facet[];
      /** Recovery-log entries one committed decision takes; one unless said. */
      appends?: number;
    }
  | { mode: "owed"; issue: number; reason: string };

export type OperationTable = Record<Operation, OperationRule>;

export interface Owed {
  issue: number;
  reason: string;
}

/** A model step the layer is held to differently: the model accepts it and the
    layer must refuse it, exactly as stated here, and change no record. */
export interface Boundary {
  name: string;
  expected: Pick<Facets, "decision" | "effects">;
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
  aliases: AliasTable;
  /** Fields inside a facet this layer cannot show. */
  fieldGaps: readonly FieldGap[];
  /** Records this layer keeps another way than the model. */
  projections: readonly Projection[];
  /** Owed because of the model's steps and state before this one, never the
      layer's answer. */
  owedByContext(
    step: ReplayStep,
    previous: StateSummary,
    earlier: readonly ReplayStep[],
  ): Owed | undefined;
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

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Let the layer answer one step; a throw names where it happened. */
async function answerStep(
  subject: ReplaySubject,
  session: Session,
  replayed: ReplayCase,
  context: StepContext,
): Promise<Observed> {
  try {
    return await session.act(context);
  } catch (error) {
    throw new ReplayCaseError(
      `${subject.name} ${replayed.name} step ${context.index} (${context.step.event.op}): ${messageOf(error)}`,
      { cause: error },
    );
  }
}

async function openCase(subject: ReplaySubject, replayed: ReplayCase) {
  try {
    return await subject.open(replayed);
  } catch (error) {
    throw new ReplayCaseError(
      `${subject.name} ${replayed.name} did not open: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

/** Where a case stops before a step: no rule covers it, or it is owed. */
function stopBefore(
  run: SubjectRun,
  subject: ReplaySubject,
  index: number,
  step: ReplayStep,
  previous: StateSummary,
  earlier: readonly ReplayStep[],
): StepContext["rule"] | undefined {
  const rule = stepRule(subject, step);
  if (rule === undefined) {
    run.problems.push(
      `${run.case} step ${index}: ${subject.name} has no rule for ${step.event.op}`,
    );
    return undefined;
  }
  const owed =
    rule.mode === "owed"
      ? rule
      : subject.owedByContext(step, previous, earlier);
  if (owed === undefined) return rule.mode === "owed" ? undefined : rule;
  run.status = "partial";
  run.stopsAt = {
    step: index,
    operation: step.event.op,
    issue: owed.issue,
    reason: owed.reason,
  };
  return undefined;
}

/** What the layer must show at a step: the model's answer, or its declared
    refusal over the records as they were. */
function wantedAt({ step, previous, rule, boundary }: StepContext): Facets {
  if (boundary) return { ...boundary.expected, ...unchangedFrom(previous) };
  const { effects, ...rest } = expectedOf(step, previous);
  const logAppends = effects.logAppends * (rule.appends ?? 1);
  return { ...rest, effects: { ...effects, logAppends } };
}

/** Compare what the layer showed with the model and add it to the run. */
function recordStep(
  run: SubjectRun,
  subject: ReplaySubject,
  context: StepContext,
  observed: Observed,
) {
  const { index, step, rule, boundary } = context;
  const wanted = wantedAt(context);
  const expected = withoutFields<Partial<Facets>>(wanted, subject.fieldGaps);
  const at = `${run.case} step ${index}: ${subject.name}`;
  run.steps.push({
    index,
    op: step.event.op,
    expected,
    observed,
    unobserved: unobservedOf(observed),
    differences: compareStep(run.case, index, step.event, expected, observed),
  });
  run.replayed += 1;
  run.problems.push(
    ...undeclared(observed, expected, rule.unobserved ?? []).map(
      (facet) =>
        `${at} observed no ${facet} for ${step.event.op}, and its rule does not say so`,
    ),
    ...fieldProblems(wanted, observed, subject.fieldGaps).map(
      (problem) => `${at} ${problem}`,
    ),
  );
  if (boundary) {
    run.status = "boundary";
    run.boundary = { step: index, name: boundary.name };
  }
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
  const session = await openCase(subject, replayCase);
  try {
    let previous = replayCase.initial;
    for (const [index, step] of replayCase.steps.entries()) {
      const earlier = replayCase.steps.slice(0, index);
      const rule = stopBefore(run, subject, index, step, previous, earlier);
      if (rule === undefined) break;
      const boundary = subject.boundaryAt?.(step, previous);
      const context: StepContext = { index, step, previous, rule, boundary };
      const observed = await answerStep(subject, session, replayCase, context);
      recordStep(run, subject, context, observed);
      if (boundary) break;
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
