/**
 * Load design/hub-protocol/page-admission-cases.json and replay each case
 * against a page admission model. Every launch case is decided at
 * `effect.reserve` and again at `effect.consume`, where the reservation is
 * already recorded and any inventory named in `expireBeforeConsume` expired.
 */
import { readFileSync } from "node:fs";
import { isRecord } from "../../lib/record.ts";
import * as reference from "./hub-page-admission.ts";
import type {
  Assignment,
  HubState,
  Inventory,
  Launch,
  LaunchTarget,
  Occurrence,
  PageResult,
  Settlement,
} from "./hub-page-admission.ts";

export type Model = Pick<
  typeof reference,
  "reserve" | "consume" | "settle" | "propose"
>;

interface PageSpec {
  inventory: string;
  offset: number;
  count: number;
  predecessor: string | null;
  total?: number;
  digestOf?: Occurrence[];
}

interface LaunchSpec {
  reservationId: string;
  workflow: string;
  workId?: string;
  attempt?: number;
  status?: Launch["status"];
  consumedSeq?: number;
  page?: PageSpec | null;
  settled?: {
    kind: string;
    exitCode?: number;
    pageResult?: "own" | "other";
    resultDigest?: string;
  };
}

interface Common {
  id: string;
  description: string;
  launches: LaunchSpec[];
  served?: string[];
  expired?: string[];
}

interface LaunchCase extends Common {
  launch: LaunchSpec;
  expireBeforeConsume?: string[];
  /** No reserve expectation: the Hub mints reservation IDs, so a case about
   * an existing reservation is decided at consume only. */
  expect: { reserve?: string; consume: string };
}

interface SettlementCase extends Common {
  reservationId: string;
  settlement: { kind: string; exitCode?: number; pageResult?: "own" | "other" };
  expect: string;
}

interface ProposalCase extends Common {
  expect: string;
}

type InventorySpec = Omit<Inventory, "digest" | "current">;

export interface PageCases {
  inventories: Record<string, InventorySpec>;
  launchCases: LaunchCase[];
  settlementCases: SettlementCase[];
  proposalCases: ProposalCase[];
  problem?: string;
}

/** The operations each kind of case guards. */
export const GUARDS = {
  launchCases: ["OP-EFF-01", "OP-EFF-02"],
  settlementCases: ["OP-EFF-04"],
  proposalCases: ["OP-HOST-07"],
} as const;

const DECISIONS = new Set([
  "admitted",
  "stale-revision",
  "effect-forbidden",
  "already-consumed",
]);
const SETTLEMENT_DECISIONS = new Set([
  "recorded",
  "reconciliation-proof-invalid",
]);
const SETTLEMENT_KINDS = new Set([
  "launch-exited",
  "definite-refusal",
  "confirmed-absent",
]);
const LAUNCH_STATUSES = new Set([
  "reserved",
  "consumed",
  "abandoned",
  "expired",
]);

const nonblank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) &&
  (value as number) >= min &&
  (value as number) <= max;

function threadOccurrenceProblem(
  value: Record<string, unknown>,
  label: string,
): string | undefined {
  const mixed = ["sourceKind", "sourceId", "sourceRevision", "findingId"].some(
    (key) => value[key] !== undefined,
  );
  return !nonblank(value.threadId) || !integer(value.threadRevision, 1) || mixed
    ? `${label}: invalid thread occurrence`
    : undefined;
}

function summaryOccurrenceProblem(
  value: Record<string, unknown>,
  label: string,
): string | undefined {
  const valid =
    nonblank(value.sourceKind) &&
    nonblank(value.sourceId) &&
    nonblank(value.findingId) &&
    integer(value.sourceRevision, 1);
  return valid ? undefined : `${label}: invalid summary occurrence`;
}

function occurrenceProblem(value: unknown, label: string): string | undefined {
  if (!isRecord(value)) return `${label}: not an occurrence`;
  return "threadId" in value || "threadRevision" in value
    ? threadOccurrenceProblem(value, label)
    : summaryOccurrenceProblem(value, label);
}

function occurrenceKey(entry: unknown): string {
  if (isRecord(entry) && "threadId" in entry)
    return JSON.stringify(["thread", entry.threadId]);
  if (!isRecord(entry)) return JSON.stringify(entry);
  return JSON.stringify([
    "summary",
    entry.sourceKind,
    entry.sourceId,
    entry.findingId,
  ]);
}

function occurrenceListProblems(
  value: unknown,
  label: string,
  allowEmpty: boolean,
): string[] {
  if (!Array.isArray(value)) return [`${label}: not an occurrence list`];
  if (!allowEmpty && value.length === 0) return [`${label}: no occurrences`];
  const problems = value.flatMap((entry, index) => {
    const problem = occurrenceProblem(entry, `${label}[${index}]`);
    return problem ? [problem] : [];
  });
  if (problems.length > 0) return problems;
  const keys = value.map(occurrenceKey);
  return new Set(keys).size === keys.length
    ? []
    : [`${label}: duplicate occurrence identity`];
}

function inventoryProblem(
  value: Record<string, unknown>,
  label: string,
  inventories: Record<string, unknown>,
  allowUnknownInventory: boolean,
): string[] {
  if (!nonblank(value.inventory)) return [`${label}.inventory is not a name`];
  if (!allowUnknownInventory && !Object.hasOwn(inventories, value.inventory))
    return [`${label}: unknown inventory ${value.inventory}`];
  return [];
}

function validPredecessor(value: unknown): boolean {
  return value === null || nonblank(value);
}

function pageRangeProblems(
  value: Record<string, unknown>,
  label: string,
): string[] {
  const problems: string[] = [];
  const validOffset = integer(value.offset, 0);
  const validCount = integer(value.count, 1);
  if (!validOffset)
    problems.push(`${label}.offset is not a nonnegative integer`);
  if (!validCount) problems.push(`${label}.count is not a positive integer`);
  if (!validPredecessor(value.predecessor))
    problems.push(`${label}.predecessor is not null or a reservation id`);
  const total = value.total;
  if (total === undefined) return problems;
  const fits =
    integer(total, 1) &&
    validOffset &&
    validCount &&
    (value.offset as number) + (value.count as number) <= (total as number);
  if (!fits) problems.push(`${label}.total is outside the page range`);
  return problems;
}

function pageSpecProblems(
  value: unknown,
  label: string,
  inventories: Record<string, unknown>,
  allowUnknownInventory: boolean,
): string[] {
  if (!isRecord(value)) return [`${label}: not a page spec`];
  return [
    ...inventoryProblem(value, label, inventories, allowUnknownInventory),
    ...pageRangeProblems(value, label),
    ...(value.digestOf === undefined
      ? []
      : occurrenceListProblems(value.digestOf, `${label}.digestOf`, false)),
  ];
}

function validPageResult(value: unknown): boolean {
  return value === "own" || value === "other";
}

function settlementKindProblems(
  value: Record<string, unknown>,
  label: string,
): string[] {
  const problems: string[] = [];
  if (value.exitCode !== undefined && !integer(value.exitCode, 0, 255))
    problems.push(`${label}.exitCode is not 0..255`);
  if (value.pageResult !== undefined && !validPageResult(value.pageResult))
    problems.push(`${label}.pageResult is not own or other`);
  if (value.resultDigest !== undefined && !nonblank(value.resultDigest))
    problems.push(`${label}.resultDigest is not a digest`);
  if (value.kind !== "launch-exited" && value.pageResult !== undefined)
    problems.push(`${label}.pageResult is only for launch-exited`);
  return problems;
}

function settledProblems(value: unknown, label: string): string[] {
  if (!isRecord(value)) return [`${label}: not a settlement spec`];
  if (!SETTLEMENT_KINDS.has(String(value.kind)))
    return [`${label}.kind is not a settlement kind`];
  return settlementKindProblems(value, label);
}

function optionalTextProblem(
  value: unknown,
  key: string,
  label: string,
): string | undefined {
  return value !== undefined && !nonblank(value)
    ? `${label}.${key} is blank`
    : undefined;
}

function optionalIntegerProblem(
  value: unknown,
  key: string,
  label: string,
): string | undefined {
  return value !== undefined && !integer(value, 1)
    ? `${label}.${key} is not a positive integer`
    : undefined;
}

function launchIdentityProblems(
  value: Record<string, unknown>,
  label: string,
): string[] {
  const problems: string[] = [];
  if (!nonblank(value.reservationId))
    problems.push(`${label}.reservationId is blank`);
  if (!nonblank(value.workflow)) problems.push(`${label}.workflow is blank`);
  for (const problem of [
    optionalTextProblem(value.workId, "workId", label),
    optionalIntegerProblem(value.attempt, "attempt", label),
    optionalIntegerProblem(value.consumedSeq, "consumedSeq", label),
  ])
    if (problem !== undefined) problems.push(problem);
  if (value.status !== undefined && !LAUNCH_STATUSES.has(String(value.status)))
    problems.push(`${label}.status is not a launch status`);
  return problems;
}

function launchSpecProblems(
  value: unknown,
  label: string,
  inventories: Record<string, unknown>,
  allowUnknownInventory = false,
): string[] {
  if (!isRecord(value)) return [`${label}: not a launch spec`];
  return [
    ...launchIdentityProblems(value, label),
    ...(value.page === undefined || value.page === null
      ? []
      : pageSpecProblems(
          value.page,
          `${label}.page`,
          inventories,
          allowUnknownInventory,
        )),
    ...(value.settled === undefined
      ? []
      : settledProblems(value.settled, `${label}.settled`)),
  ];
}

function namesListProblem(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) && value.every(nonblank)
    ? undefined
    : `${label} is not a list of names`;
}

function servedProblems(
  value: unknown,
  label: string,
  inventories: Record<string, unknown>,
): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((name) =>
    nonblank(name) && !Object.hasOwn(inventories, name)
      ? [`${label}: serves unknown inventory ${name}`]
      : [],
  );
}

function commonProblems(
  value: Record<string, unknown>,
  label: string,
  inventories: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  if (!nonblank(value.id)) problems.push(`${label}.id is blank`);
  if (!nonblank(value.description))
    problems.push(`${label}.description is blank`);
  for (const key of ["served", "expired"] as const) {
    const problem = namesListProblem(value[key], `${label}.${key}`);
    if (problem !== undefined) problems.push(problem);
  }
  problems.push(...servedProblems(value.served, label, inventories));
  if (!Array.isArray(value.launches)) {
    problems.push(`${label}.launches is not a list`);
    return problems;
  }
  value.launches.forEach((spec, index) => {
    problems.push(
      ...launchSpecProblems(spec, `${label}.launches[${index}]`, inventories),
    );
  });
  return problems;
}

function inventoryProblems(name: string, spec: unknown): string[] {
  if (!isRecord(spec)) return [`inventory ${name}: not an object`];
  const problems = nonblank(name) ? [] : ["inventory has a blank name"];
  problems.push(
    ...occurrenceListProblems(
      spec.occurrences,
      `inventory ${name}.occurrences`,
      false,
    ),
  );
  if (!integer(spec.summaryFindings, 0))
    problems.push(`inventory ${name}.summaryFindings is not a count`);
  problems.push(...inventoryPagesProblems(name, spec));
  return problems;
}

function inventoryPagesProblems(
  name: string,
  spec: Record<string, unknown>,
): string[] {
  if (!Array.isArray(spec.pages))
    return [`inventory ${name}.pages is not a list`];
  const length = Array.isArray(spec.occurrences) ? spec.occurrences.length : 0;
  return spec.pages.flatMap((page, index) => {
    const label = `inventory ${name}.pages[${index}]`;
    const bounded =
      Array.isArray(page) &&
      page.length === 2 &&
      integer(page[0], 0) &&
      integer(page[1], 1) &&
      (page[0] as number) + (page[1] as number) <= length;
    return bounded ? [] : [`${label}: not a bounded page`];
  });
}

function launchExpectationProblems(expect: unknown, label: string): string[] {
  if (!isRecord(expect)) return [`${label}.expect is not an object`];
  const problems: string[] = [];
  if (!DECISIONS.has(String(expect.consume)))
    problems.push(`${label}.expect.consume is not a decision`);
  if (expect.reserve !== undefined && !DECISIONS.has(String(expect.reserve)))
    problems.push(`${label}.expect.reserve is not a decision`);
  return problems;
}

function launchCaseProblems(
  item: Record<string, unknown>,
  label: string,
  inventories: Record<string, unknown>,
): string[] {
  const expect = isRecord(item.expect) ? item.expect : {};
  const refused =
    expect.consume === "effect-forbidden" &&
    (expect.reserve === undefined || expect.reserve === "effect-forbidden");
  const problems: string[] = [
    ...launchSpecProblems(item.launch, `${label}.launch`, inventories, refused),
    ...launchExpectationProblems(item.expect, label),
  ];
  if (
    item.expireBeforeConsume !== undefined &&
    (!Array.isArray(item.expireBeforeConsume) ||
      !item.expireBeforeConsume.every(nonblank))
  )
    problems.push(`${label}.expireBeforeConsume is not a list of names`);
  return problems;
}

function settlementCaseProblems(
  item: Record<string, unknown>,
  label: string,
): string[] {
  const problems = nonblank(item.reservationId)
    ? []
    : [`${label}.reservationId is blank`];
  problems.push(...settledProblems(item.settlement, `${label}.settlement`));
  if (!SETTLEMENT_DECISIONS.has(String(item.expect)))
    problems.push(`${label}.expect is not a settlement decision`);
  return problems;
}

function caseItemProblems(
  key: string,
  item: Record<string, unknown>,
  label: string,
  inventories: Record<string, unknown>,
): string[] {
  const problems = commonProblems(item, label, inventories);
  if (key === "launchCases")
    return [...problems, ...launchCaseProblems(item, label, inventories)];
  if (key === "settlementCases")
    return [...problems, ...settlementCaseProblems(item, label)];
  return DECISIONS.has(String(item.expect))
    ? problems
    : [...problems, `${label}.expect is not a decision`];
}

function caseListProblems(
  key: string,
  list: readonly unknown[],
  inventories: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  list.forEach((item, index) => {
    if (!isRecord(item)) {
      problems.push(`${key}[${index}]: not an object`);
      return;
    }
    const label = nonblank(item.id) ? item.id : `${key}[${index}]`;
    problems.push(...caseItemProblems(key, item, label, inventories));
  });
  return problems;
}

function caseProblems(value: unknown): string[] {
  if (!isRecord(value)) return ["not an object"];
  const problems: string[] = [];
  if (!isRecord(value.inventories))
    problems.push("inventories is not an object");
  const inventories = isRecord(value.inventories) ? value.inventories : {};
  for (const [name, spec] of Object.entries(inventories))
    problems.push(...inventoryProblems(name, spec));
  for (const key of Object.keys(GUARDS)) {
    const list = value[key];
    if (!Array.isArray(list)) {
      problems.push(`${key} is not a list`);
      continue;
    }
    problems.push(...caseListProblems(key, list, inventories));
  }
  return problems;
}

/** The case file, or an empty set carrying the reason it could not load. */
export function loadPageCases(path: string): PageCases {
  let value: unknown;
  let cause = "its top level lacks inventories or a case list";
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    cause = error instanceof Error ? error.message : String(error);
  }
  if (value !== undefined) {
    const problems = caseProblems(value);
    if (problems.length === 0) return value as PageCases;
    cause = problems[0] ?? cause;
  }
  return {
    inventories: {},
    launchCases: [],
    settlementCases: [],
    proposalCases: [],
    problem: `${path}: not a page admission case set (${cause})`,
  };
}

/** Every case id with the operations it guards, in file order. */
export function caseIds(
  cases: PageCases,
): { id: string; guards: readonly string[] }[] {
  return [
    ...cases.launchCases.map((c) => ({
      id: c.id,
      guards: GUARDS.launchCases.filter(
        (op) => op === "OP-EFF-02" || c.expect.reserve !== undefined,
      ),
    })),
    ...cases.settlementCases.map(({ id }) => ({
      id,
      guards: GUARDS.settlementCases,
    })),
    ...cases.proposalCases.map(({ id }) => ({
      id,
      guards: GUARDS.proposalCases,
    })),
  ];
}

const WORK_ID = "work-page";
const ATTEMPT = 1;
const OWN_RESULT_DIGEST = `sha256:${"c".repeat(64)}`;
const OTHER_RESULT_DIGEST = `sha256:${"d".repeat(64)}`;
const OTHER_ASSIGNMENT_DIGEST = `sha256:${"e".repeat(64)}`;

function assignment(
  cases: PageCases,
  page: PageSpec,
  workId: string,
  attempt: number,
): Assignment {
  const occurrences = cases.inventories[page.inventory]?.occurrences ?? [];
  const own = occurrences.slice(page.offset, page.offset + page.count);
  const total = page.total ?? occurrences.length;
  const orderId = `order-${page.offset}`;
  const targets = page.digestOf ?? own;
  return {
    inventoryDigest: page.inventory,
    offset: page.offset,
    count: page.count,
    total,
    orderId,
    assignmentDigest: reference.pageDigest({
      workId,
      attempt,
      inventoryDigest: page.inventory,
      offset: page.offset,
      count: page.count,
      total,
      orderId,
      targets,
    }),
    predecessorReservationId: page.predecessor,
  };
}

function target(cases: PageCases, spec: LaunchSpec): LaunchTarget {
  const workId = spec.workId ?? WORK_ID;
  const attempt = spec.attempt ?? ATTEMPT;
  return spec.page
    ? {
        workflow: spec.workflow,
        workId,
        attempt,
        reviewAssignment: assignment(cases, spec.page, workId, attempt),
      }
    : { workflow: spec.workflow, workId, attempt };
}

function pageResultOf(
  page: Assignment | undefined,
  spec: NonNullable<LaunchSpec["settled"]>,
): PageResult | undefined {
  if (spec.pageResult === "own")
    return {
      assignmentDigest: page?.assignmentDigest ?? `sha256:${"0".repeat(64)}`,
      resultDigest: spec.resultDigest ?? OWN_RESULT_DIGEST,
    };
  if (spec.pageResult === "other")
    return {
      assignmentDigest: OTHER_ASSIGNMENT_DIGEST,
      resultDigest: spec.resultDigest ?? OTHER_RESULT_DIGEST,
    };
  return undefined;
}

function settlement(
  page: Assignment | undefined,
  spec: NonNullable<LaunchSpec["settled"]>,
): Settlement {
  if (spec.kind !== "launch-exited")
    return { kind: spec.kind as "definite-refusal" | "confirmed-absent" };
  const result = pageResultOf(page, spec);
  return {
    kind: "launch-exited",
    exitCode: spec.exitCode ?? 0,
    ...(result === undefined ? {} : { pageResult: result }),
  };
}

function launch(cases: PageCases, spec: LaunchSpec): Launch {
  const t = target(cases, spec);
  const status = spec.status ?? "consumed";
  return {
    reservationId: spec.reservationId,
    target: t,
    status,
    ...(status === "consumed" ? { consumedSeq: spec.consumedSeq ?? 1 } : {}),
    ...(spec.settled
      ? { settlement: settlement(t.reviewAssignment, spec.settled) }
      : {}),
  };
}

function state(
  cases: PageCases,
  c: Common,
  extra: { launches?: Launch[]; expired?: string[] } = {},
): HubState {
  const expired = new Set([...(c.expired ?? []), ...(extra.expired ?? [])]);
  const served = c.served ?? ["inv-a"];
  return {
    inventories: served.map((name) => ({
      ...(cases.inventories[name] ?? { occurrences: [], pages: [] }),
      summaryFindings: cases.inventories[name]?.summaryFindings ?? 0,
      digest: name,
      current: !expired.has(name),
    })),
    launches: [
      ...c.launches.map((l) => launch(cases, l)),
      ...(extra.launches ?? []),
    ],
  };
}

function launchProblems(
  cases: PageCases,
  c: LaunchCase,
  model: Model,
): string[] {
  const t = target(cases, c.launch);
  const id = c.launch.reservationId;
  const reserved = c.launches.some((l) => l.reservationId === id)
    ? []
    : [{ reservationId: id, target: t, status: "reserved" as const }];
  const got = {
    reserve:
      c.expect.reserve === undefined
        ? undefined
        : model.reserve(state(cases, c), id, t),
    consume: model.consume(
      state(cases, c, {
        launches: reserved,
        expired: c.expireBeforeConsume ?? [],
      }),
      id,
    ),
  };
  return (["reserve", "consume"] as const).flatMap((step) =>
    got[step] === c.expect[step]
      ? []
      : [`${c.id}: ${step} decided ${got[step]}, expected ${c.expect[step]}`],
  );
}

/** Each case that serves an inventory the case file does not define. */
function unknownInventories(cases: PageCases): string[] {
  const all = [
    ...cases.launchCases,
    ...cases.settlementCases,
    ...cases.proposalCases,
  ];
  return all.flatMap((c) =>
    (c.served ?? ["inv-a"])
      .filter((name) => !Object.hasOwn(cases.inventories, name))
      .map((name) => `${c.id}: serves unknown inventory ${name}`),
  );
}

/** Every case the model decides differently from its recorded expectation. */
export function runPageCases(
  cases: PageCases,
  model: Model = reference,
): string[] {
  const seen = new Set<string>();
  const duplicate = caseIds(cases).flatMap(({ id }) => {
    const repeated = seen.has(id);
    seen.add(id);
    return repeated ? [`${id}: case id listed twice`] : [];
  });
  const settled = cases.settlementCases.flatMap((c) => {
    const page = c.launches.find((l) => l.reservationId === c.reservationId);
    const own = page?.page
      ? assignment(cases, page.page, WORK_ID, ATTEMPT)
      : undefined;
    const got = model.settle(
      state(cases, c),
      c.reservationId,
      settlement(own, c.settlement),
    );
    return got === c.expect
      ? []
      : [`${c.id}: settlement decided ${got}, expected ${c.expect}`];
  });
  const proposed = cases.proposalCases.flatMap((c) => {
    const got = model.propose(state(cases, c));
    return got === c.expect
      ? []
      : [`${c.id}: proposal decided ${got}, expected ${c.expect}`];
  });
  return [
    ...(cases.problem ? [cases.problem] : []),
    ...duplicate,
    ...unknownInventories(cases),
    ...cases.launchCases.flatMap((c) => launchProblems(cases, c, model)),
    ...settled,
    ...proposed,
  ];
}
