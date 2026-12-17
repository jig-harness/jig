/**
 * What a review case says at a given second, read from its steps and its
 * handwritten expectation alone: the facts in force, the page an order was
 * given, how a review result misses the requirement.
 */
import {
  completeReading,
  expand,
  nameOf,
  type Reading,
} from "./review-inventory.ts";
import type {
  Binding,
  Change,
  Result,
  ReviewCase,
  Step,
  Write,
} from "./review-types.ts";

export type StepOf<K extends Step["do"]> = Extract<Step, { do: K }>;

export function steps<K extends Step["do"]>(
  c: ReviewCase,
  kind: K,
): StepOf<K>[] {
  return c.steps.filter((s): s is StepOf<K> => s.do === kind);
}

export const refusedWith = (c: ReviewCase, at: number, code: string) =>
  c.expect.refusals.some((r) => r.at === at && r.code === code);

/** The steps of this kind refused with this code. */
export const refusedSteps = <K extends Step["do"]>(
  c: ReviewCase,
  kind: K,
  code: string,
): StepOf<K>[] => steps(c, kind).filter((s) => refusedWith(c, s.at, code));

export const admitted = (c: ReviewCase, w: Write) =>
  c.expect.admittedWrites.includes(w.at);

export interface State extends Binding {
  inScope: boolean;
  reviewerProfileRevision: number;
}

/** The facts in force just before a second of the case. */
export function stateAt(c: ReviewCase, at: number): State {
  let state: State = {
    ...c.binding,
    inScope: true,
    reviewerProfileRevision: 1,
  };
  for (const step of steps(c, "change")) {
    if (step.at >= at) break;
    const {
      do: _do,
      at: _at,
      findings: _findings,
      pages: _pages,
      expired: _expired,
      ...facts
    } = step;
    state = { ...state, ...facts };
  }
  return state;
}

/** The inventory the source held just before a second, read whole. */
export function sourceAt(c: ReviewCase, at: number): Reading {
  let { findings, pages } = c.inventory;
  for (const step of steps(c, "change")) {
    if (step.at >= at) break;
    findings = step.findings ?? findings;
    pages = step.pages ?? pages;
  }
  return completeReading(findings, pages);
}

/** The facts a change really alters; the digest only follows them. */
export function altered(c: ReviewCase, change: Change): string[] {
  const before = stateAt(c, change.at);
  const after = stateAt(c, change.at + 1);
  const facts = (Object.keys(after) as (keyof State)[]).filter(
    (key) => key !== "inventoryDigest" && before[key] !== after[key],
  );
  return change.findings || change.pages ? [...facts, "findings"] : facts;
}

/** The findings of the page an admitted order was given. */
export function pageOf(c: ReviewCase, order: string): string[] {
  const assigned = c.expect.assignments.find((a) => a.order === order);
  if (!assigned) return [];
  const handoff = steps(c, "handoff").findLast((h) => h.order === order);
  const { findings } = sourceAt(c, handoff?.at ?? 0);
  return findings.slice(assigned.offset, assigned.offset + assigned.count);
}

const RESULT_FACTS = [
  "headSha",
  "baseSha",
  "policyRevision",
  "reviewerProfileRevision",
] as const;

/** Every way a review result misses the requirement in force at a second. */
export function shortfalls(c: ReviewCase, r: Result, at: number): string[] {
  const bound = { ...stateAt(c, r.at), ...r };
  const now = stateAt(c, at);
  return [
    ...(r.coverage === "complete" ? [] : ["coverage"]),
    ...(r.purpose === undefined ? [] : ["purpose"]),
    ...RESULT_FACTS.filter((key) => bound[key] !== now[key]),
  ];
}

const identities = (names: readonly string[]) =>
  names.map((name) => name.replace(/@\d+$/, ""));
const equal = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify(a) === JSON.stringify(b);

export type Deviation =
  | "reordered"
  | "revision"
  | "missing"
  | "extra"
  | "swapped";

const DEVIATIONS: [Deviation, (got: string[], want: string[]) => boolean][] = [
  [
    "reordered",
    (got, want) =>
      equal(
        got.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        want.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
  ],
  ["revision", (got, want) => equal(identities(got), identities(want))],
  ["missing", (got, want) => got.every((name) => want.includes(name))],
  ["extra", (got, want) => want.every((name) => got.includes(name))],
  ["swapped", (got, want) => got.length === want.length],
];

/** The one way a proposal's outcomes differ from its page, or null. */
export function deviation(
  c: ReviewCase,
  { order, findings }: StepOf<"propose">,
): Deviation | null {
  const want = pageOf(c, order);
  const got = expand(findings ?? []).map(nameOf);
  if (!findings || equal(got, want)) return null;
  return DEVIATIONS.find(([, differs]) => differs(got, want))?.[0] ?? null;
}
