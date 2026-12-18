/**
 * Load, validate and judge the review cases in
 * design/hub-parity/review-cases/. Each holds a frozen review inventory, the
 * steps of one walk through its pages and a handwritten expectation.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { errorCodes } from "./review-frames.ts";
import {
  expand,
  nameOf,
  parseFindings,
  type Reading,
  referenceReadings,
} from "./review-inventory.ts";
import type { Fault } from "./review-faults.ts";
import { replayReview } from "./review-model.ts";
import type {
  Change,
  Expectation,
  ReviewCase,
  Run,
  Step,
  Write,
} from "./review-types.ts";

/** Why the dispatcher itself refuses to advance; every other code is the protocol's. */
export const LOCAL_REASONS = [
  "attempt-spent",
  "conflicting-retry",
  "identity-repeated",
  "inventory-over-limit",
  "launch-unsettled",
  "binding-mismatch",
  "page-mismatch",
  "page-missing",
  "page-out-of-order",
  "page-unverified",
  "previous-page-open",
  "reply-unverified",
  "review-incomplete",
  "review-required",
  "round-incomplete",
];

const BINDING_KEYS = [
  "workId",
  "repo",
  "attempt",
  "authorityGeneration",
  "grantRevision",
  "prNumber",
  "headSha",
  "baseSha",
  "policyRevision",
  "evidenceRevision",
  "inventoryDigest",
];
const CASE_KEYS = [
  "id",
  "title",
  "clock",
  "binding",
  "inventory",
  "steps",
  "expect",
];
const EXPECT_KEYS = [
  "findings",
  "assignments",
  "refusals",
  "covered",
  "reviewSatisfied",
  "admittedWrites",
];
const ASSIGNMENT_KEYS = ["order", "attempt", "offset", "count"];
/** The fields each step needs, then those it may carry; anything else is refused. */
const STEP_KEYS: Record<string, [string[], string[]]> = {
  read: [
    [],
    ["offset", "digest", "total", "grantRevision", "projection", "reply"],
  ],
  handoff: [["order", "offset"], []],
  propose: [
    ["order"],
    ["findings", "evidenceRevision", "disposition", "replies", "echo", "reply"],
  ],
  settle: [["order"], []],
  refuse: [["order", "code"], []],
  timeout: [["order"], []],
  change: [
    [],
    [
      ...BINDING_KEYS.filter(
        (k) => !["workId", "repo", "attempt", "prNumber"].includes(k),
      ),
      "findings",
      "pages",
      "inScope",
      "reviewerProfileRevision",
      "expired",
    ],
  ],
  restart: [["attempt"], []],
  result: [
    ["coverage"],
    [
      "purpose",
      "headSha",
      "baseSha",
      "policyRevision",
      "reviewerProfileRevision",
    ],
  ],
  write: [["kind"], ["target"]],
};
const ECHO_KEYS = [
  "order",
  "workId",
  "attempt",
  "offset",
  "total",
  "inventoryDigest",
];
/** The values a field may hold, where it may not hold just any. */
const CHOICES: Record<string, string[]> = {
  reply: ["lost", "truncated"],
  projection: ["threads"],
  disposition: ["fixed", "deferred", "needs-human"],
  coverage: ["complete", "partial"],
  kind: ["push", "reply", "resolve", "merge"],
};
const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function keyIssues(
  label: string,
  part: object,
  required: string[],
  optional: string[] = [],
): string[] {
  const allowed = [...required, ...optional];
  return [
    ...required
      .filter((key) => !(key in part))
      .map((key) => `${label} needs ${key}`),
    ...Object.keys(part)
      .filter((key) => !allowed.includes(key))
      .map((key) => `unknown ${label} field ${key}`),
  ];
}

function stepIssues(steps: Step[]): string[] {
  return steps.flatMap((step, i) => {
    const keys = STEP_KEYS[step.do];
    if (!keys) return [`unknown step ${step.do}`];
    const previous = steps[i - 1]?.at ?? -1;
    return [
      ...keyIssues(step.do, step, ["at", "do", ...keys[0]], keys[1]),
      ...(step.at > previous
        ? []
        : [`step at ${step.at}s does not follow the one at ${previous}s`]),
      ...choiceIssues(step),
      ...detailIssues(step),
    ];
  });
}

function choiceIssues(step: Step): string[] {
  return Object.entries(step)
    .filter(([key, value]) => CHOICES[key]?.includes(value) === false)
    .map(([key, value]) => `${step.do} ${key} cannot be ${value}`);
}

function detailIssues(step: Step): string[] {
  switch (step.do) {
    case "change":
      return changeIssues(step);
    case "propose":
      return [
        ...namelessIssues([...(step.findings ?? []), ...(step.replies ?? [])]),
        ...keyIssues("echo", step.echo ?? {}, [], ECHO_KEYS),
      ];
    case "write":
      return targetIssues(step);
    default:
      return [];
  }
}

const namelessIssues = (lines: string[]): string[] =>
  lines
    .filter((line) => parseFindings(line) === null)
    .map((line) => `"${line}" names no finding`);

/** A thread write names the one finding it writes to; no other write names any. */
function targetIssues({ kind, target }: Write): string[] {
  const threadWrite = kind === "reply" || kind === "resolve";
  if (target === undefined) return threadWrite ? [`${kind} needs target`] : [];
  if (!threadWrite) return [`${kind} takes no target`];
  return parseFindings(target)?.length === 1
    ? []
    : [`"${target}" names no single finding`];
}

/** The inventory digest binds the grant, its scope and the source, so a changed one cannot keep it. */
function changeIssues(step: Change): string[] {
  const {
    do: _do,
    at,
    expired: _expired,
    reviewerProfileRevision: _profile,
    inventoryDigest,
    ...bound
  } = step;
  const found: string[] = [];
  if (Object.keys(bound).length > 0 && inventoryDigest === undefined)
    found.push(`change at ${at}s keeps the digest of another inventory`);
  if (step.findings && step.evidenceRevision === undefined)
    found.push(
      `change at ${at}s edits findings without a new evidenceRevision`,
    );
  return found;
}

/**
 * A change that names a digest names one the case has not used, since every
 * digest keys the one inventory frozen under it, and the evidence revision only
 * moves forward.
 */
function sequenceIssues(c: ReviewCase): string[] {
  let { inventoryDigest: digest, evidenceRevision: evidence } = c.binding;
  const used = new Set([digest]);
  const found: string[] = [];
  for (const step of c.steps) {
    if (step.do !== "change") continue;
    if (step.inventoryDigest === digest)
      found.push(`change at ${step.at}s repeats the digest in force`);
    else if (
      step.inventoryDigest !== undefined &&
      used.has(step.inventoryDigest)
    )
      found.push(`change at ${step.at}s reuses an earlier digest`);
    if ((step.evidenceRevision ?? Infinity) <= evidence)
      found.push(
        `change at ${step.at}s does not move the evidence revision forward`,
      );
    digest = step.inventoryDigest ?? digest;
    evidence = step.evidenceRevision ?? evidence;
    used.add(digest);
  }
  return found;
}

function inventoryIssues(findings: string[], pages: number[]): string[] {
  const total = findings.flatMap((line) => parseFindings(line) ?? []).length;
  const sum = pages.reduce((a, b) => a + b, 0);
  return [
    ...namelessIssues(findings),
    ...(sum === total ? [] : [`pages hold ${sum} of ${total} findings`]),
    ...(pages.every((n) => n >= 1 && n <= 200)
      ? []
      : ["a page holds 1 to 200 findings"]),
  ];
}

function expectIssues(c: ReviewCase, codes: ReadonlySet<string>): string[] {
  const times = new Set(c.steps.map((s) => s.at));
  const named = [
    ...c.expect.refusals.map((r) => r.at),
    ...c.expect.admittedWrites,
  ];
  return [
    ...keyIssues("expect", c.expect, EXPECT_KEYS),
    ...c.expect.assignments.flatMap((a) =>
      keyIssues("assignment", a, ASSIGNMENT_KEYS),
    ),
    ...namelessIssues(c.expect.findings),
    ...c.expect.refusals
      .filter((r) => !codes.has(r.code) && !LOCAL_REASONS.includes(r.code))
      .map((r) => `unknown refusal ${r.code}`),
    ...named
      .filter((at) => !times.has(at))
      .map((at) => `expect names no step at ${at}s`),
  ];
}

function isReviewCase(value: unknown): value is ReviewCase {
  if (!isRecord(value)) return false;
  const { id, title, clock, binding, inventory, steps, expect } = value;
  return (
    [id, title, clock].every((v) => typeof v === "string") &&
    isRecord(binding) &&
    isRecord(inventory) &&
    [inventory.findings, inventory.pages].every(Array.isArray) &&
    Array.isArray(steps) &&
    steps.every((s) => isRecord(s) && typeof s.at === "number") &&
    isRecord(expect) &&
    ["findings", "assignments", "refusals", "admittedWrites"].every((k) =>
      Array.isArray(expect[k]),
    )
  );
}

export interface LoadedReview {
  case?: ReviewCase;
  problems: string[];
}

export function parseReviewCase(text: string): LoadedReview {
  const c: unknown = JSON.parse(text);
  if (!isReviewCase(c)) return { problems: ["is not a review case"] };
  const problems = [
    ...keyIssues("case", c, CASE_KEYS),
    ...keyIssues("binding", c.binding, BINDING_KEYS),
    ...keyIssues("inventory", c.inventory, ["findings", "pages"]),
    ...(UTC_SECOND.test(c.clock)
      ? []
      : ["clock is not a UTC timestamp to the second"]),
    ...(c.binding.repo.startsWith("sandbox/")
      ? []
      : [`repository ${c.binding.repo} is not a sandbox repository`]),
    ...stepIssues(c.steps),
    ...sequenceIssues(c),
    ...inventoryIssues(c.inventory.findings, c.inventory.pages),
    ...c.steps.flatMap((s) =>
      s.do === "change" && s.findings
        ? inventoryIssues(s.findings, s.pages ?? c.inventory.pages)
        : [],
    ),
    ...expectIssues(c, errorCodes()),
  ];
  return { case: c, problems };
}

/** Every case in the folder by file name, which must be the case's id. */
export function loadReviewCases(dir: string): Map<string, LoadedReview> {
  const loaded = new Map<string, LoadedReview>();
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".json")) continue;
    const id = file.slice(0, -".json".length);
    const entry = parseReviewCase(readFileSync(join(dir, file), "utf8"));
    if (entry.case && entry.case.id !== id)
      entry.problems.push(`its id is ${entry.case.id}`);
    loaded.set(id, entry);
  }
  return loaded;
}

/** Hold a replay against the handwritten expectation, field by field. */
function againstExpectation(c: ReviewCase, run: Run): string[] {
  const expected: Expectation = {
    ...c.expect,
    findings: expand(c.expect.findings).map(nameOf),
  };
  const fields = Object.keys(expected) as (keyof Expectation)[];
  return fields.flatMap((field) =>
    mismatch(field, expected[field], run[field]),
  );
}

/** The first entry where a list differs, or the value itself. */
function mismatch(field: string, want: unknown, got: unknown): string[] {
  const text = (value: unknown) => JSON.stringify(value) ?? "nothing";
  if (text(want) === text(got)) return [];
  if (!Array.isArray(want) || !Array.isArray(got))
    return [`expected ${field} ${text(want)}, got ${text(got)}`];
  let i = 0;
  while (text(want[i]) === text(got[i])) i++;
  return [
    `expected ${field}[${i}] ${text(want[i])}, got ${text(got[i])} (${want.length} expected, ${got.length} found)`,
  ];
}

/**
 * Hold a replay against the complete reading of the inventory it walked. Only
 * a run that walked nothing is held against the empty reading.
 */
export function againstReference(c: ReviewCase, run: Run): string[] {
  const readings = referenceReadings(c);
  const read = run.walked === null ? undefined : readings.get(run.walked);
  if (run.walked !== null && !read)
    return [`the walked inventory ${run.walked} is none the case holds`];
  const whole: Reading = read ?? { findings: [], pages: [] };
  const seen = new Set(run.findings);
  const attempt = run.assignments.at(-1)?.attempt;
  const walk = run.assignments
    .filter((a) => a.attempt === attempt)
    .map(({ offset, count }) => ({ offset, count }));
  const due = run.covered ? whole.pages : whole.pages.slice(0, walk.length);
  return [
    ...(seen.size === run.findings.length ? [] : ["a finding is duplicated"]),
    ...run.findings
      .filter((f) => !whole.findings.includes(f))
      .map((f) => `${f} is not in the complete reading`),
    ...(run.covered
      ? whole.findings.filter((f) => !seen.has(f)).map((f) => `${f} is lost`)
      : []),
    ...(JSON.stringify(walk) === JSON.stringify(due)
      ? []
      : ["the assignment order differs from the complete reading"]),
  ];
}

/** Replay one case; every way it misses its expectation or the complete reading. */
export function runReviewCase(c: ReviewCase, fault?: Fault): string[] {
  const run = replayReview(c, fault);
  const found = [
    ...run.defects,
    ...againstExpectation(c, run),
    ...againstReference(c, run),
  ];
  if (found.length === 0) return [];
  return [
    ...found,
    ...run.rejected.map((why) => `refused as invalid-request: ${why}`),
  ];
}
