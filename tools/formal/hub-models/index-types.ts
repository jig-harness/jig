import { isRecord } from "../../../lib/record.ts";

/** The checked index of hosted-Hub model obligations (`formal/hub/index.json`). */

export type TransitionKind = "init" | "transition" | "environment" | "driver";

export interface Transition {
  readonly action: string;
  readonly kind: TransitionKind;
  /** Catalog operations this action models (kind `transition` needs one). */
  readonly operations: readonly string[];
  /** The assumption an `environment` action stands for. */
  readonly assumption?: string;
  readonly note: string;
}

export interface Assumption {
  readonly id: string;
  readonly text: string;
  /** The adapter or test that must establish it, or what is still owed. */
  readonly testedAt: string;
}

export interface Fault {
  readonly id: string;
  /** The deliberate fault, in words. */
  readonly fault: string;
  /** The driver action that includes the faulty form. */
  readonly step: string;
  /** The invariant the faulty driver must violate. */
  readonly invariant: string;
  readonly maxSteps?: number;
}

export interface Obligation {
  readonly status: "planned" | "proved" | "ready";
  readonly issue?: string;
  readonly obligation: string;
  /** Lean theorem names (proof) the status `proved` needs. */
  readonly theorems?: readonly string[];
  /** Replay adapter module and its tests, for status `ready`. */
  readonly adapter?: string;
  readonly tests?: readonly string[];
}

export interface Rule {
  readonly id: string;
  readonly boundary: string;
  readonly origin: string;
  readonly statement: string;
  readonly owner: string;
  readonly model: {
    readonly path: string;
    readonly module: string;
    readonly sha256: string;
  };
  readonly bounds: {
    readonly maxSteps: number;
    readonly actors: string;
    readonly values: string;
  };
  readonly assumptions: readonly Assumption[];
  readonly transitions: readonly Transition[];
  readonly safety: readonly string[];
  readonly witness: string;
  readonly faults: readonly Fault[];
  readonly proof: Obligation;
  readonly replay: Obligation;
}

export type Disposition = "modeled" | "not-modeled" | "deferred";

export interface OperationEntry {
  readonly id: string;
  readonly kind: string;
  readonly version: number;
  readonly risk: string;
  readonly spec: string;
  readonly specSha256: string;
  readonly disposition: Disposition;
  readonly rules: readonly string[];
  readonly reason?: string;
  readonly issue?: string;
  /** Why a changed specification left every model unchanged. */
  readonly unchangedReason?: string;
}

export interface HubModelIndex {
  readonly version: 1;
  readonly tools: {
    readonly quint: string;
    readonly apalache: string;
    readonly java: string;
  };
  readonly timeoutMs: number;
  readonly rules: readonly Rule[];
  readonly operations: readonly OperationEntry[];
}

const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/** An identifier that is safe as one file name component: it names trace and
    work files, so it never holds a separator, a dot segment or a space. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const safeId = (v: unknown): boolean => str(v) && SAFE_ID.test(v);
const boundedSteps = (v: unknown): boolean =>
  Number.isInteger(v) && (v as number) > 0 && (v as number) <= MAX_STEPS;

/** The most steps one check may ask Apalache for. */
export const MAX_STEPS = 64;
const strs = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

type Check = (value: unknown, at: string, problems: string[]) => void;

function field(
  value: Record<string, unknown>,
  name: string,
  at: string,
  problems: string[],
  ok: (v: unknown) => boolean,
  what: string,
): void {
  if (!ok(value[name])) problems.push(`${at}.${name} must be ${what}`);
}

function each(
  value: unknown,
  at: string,
  problems: string[],
  check: Check,
): void {
  if (!Array.isArray(value)) {
    problems.push(`${at} must be a list`);
    return;
  }
  value.forEach((item, index) => {
    check(item, `${at}[${index}]`, problems);
  });
}

const object =
  (
    inner: (v: Record<string, unknown>, at: string, p: string[]) => void,
  ): Check =>
  (value, at, problems) => {
    if (!isRecord(value)) problems.push(`${at} must be an object`);
    else inner(value, at, problems);
  };

const checkObligation = object((v, at, p) => {
  field(
    v,
    "status",
    at,
    p,
    (x) => ["planned", "proved", "ready"].includes(x as string),
    "planned, proved or ready",
  );
  field(v, "obligation", at, p, str, "a non-empty string");
});

const checkTransition = object((v, at, p) => {
  field(v, "action", at, p, str, "a non-empty string");
  field(
    v,
    "kind",
    at,
    p,
    (x) =>
      ["init", "transition", "environment", "driver"].includes(x as string),
    "init, transition, environment or driver",
  );
  field(v, "operations", at, p, strs, "a list of strings");
  field(v, "note", at, p, str, "a non-empty string");
});

const checkFault = object((v, at, p) => {
  for (const name of ["fault", "step", "invariant"])
    field(v, name, at, p, str, "a non-empty string");
  field(v, "id", at, p, safeId, "a safe identifier (letters, digits, - and _)");
  if (v.maxSteps !== undefined)
    field(
      v,
      "maxSteps",
      at,
      p,
      boundedSteps,
      `an integer from 1 to ${MAX_STEPS}`,
    );
});

const checkAssumption = object((v, at, p) => {
  for (const name of ["id", "text", "testedAt"])
    field(v, name, at, p, str, "a non-empty string");
});

const checkRule = object((v, at, p) => {
  for (const name of ["boundary", "origin", "statement", "owner", "witness"])
    field(v, name, at, p, str, "a non-empty string");
  field(v, "id", at, p, safeId, "a safe identifier (letters, digits, - and _)");
  field(
    v,
    "safety",
    at,
    p,
    (x) => strs(x) && (x as string[]).length > 0,
    "a non-empty list of strings",
  );
  const model = v.model;
  if (!isRecord(model)) p.push(`${at}.model must be an object`);
  else
    for (const name of ["path", "module", "sha256"])
      field(model, name, `${at}.model`, p, str, "a non-empty string");
  const bounds = v.bounds;
  if (!isRecord(bounds)) p.push(`${at}.bounds must be an object`);
  else {
    field(
      bounds,
      "maxSteps",
      `${at}.bounds`,
      p,
      boundedSteps,
      `an integer from 1 to ${MAX_STEPS}`,
    );
    field(bounds, "actors", `${at}.bounds`, p, str, "a non-empty string");
    field(bounds, "values", `${at}.bounds`, p, str, "a non-empty string");
  }
  each(v.assumptions, `${at}.assumptions`, p, checkAssumption);
  each(v.transitions, `${at}.transitions`, p, checkTransition);
  each(v.faults, `${at}.faults`, p, checkFault);
  checkObligation(v.proof, `${at}.proof`, p);
  checkObligation(v.replay, `${at}.replay`, p);
});

const checkOperation = object((v, at, p) => {
  for (const name of ["id", "kind", "risk", "spec", "specSha256"])
    field(v, name, at, p, str, "a non-empty string");
  field(v, "version", at, p, (x) => Number.isInteger(x), "an integer");
  field(
    v,
    "disposition",
    at,
    p,
    (x) => ["modeled", "not-modeled", "deferred"].includes(x as string),
    "modeled, not-modeled or deferred",
  );
  field(v, "rules", at, p, strs, "a list of strings");
});

/** Shape problems of a parsed index; empty when it can be read as one. */
export function indexShapeProblems(value: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(value)) return ["the index must be an object"];
  if (value.version !== 1) problems.push("version must be 1");
  const tools = value.tools;
  if (!isRecord(tools)) problems.push("tools must be an object");
  else
    for (const name of ["quint", "apalache", "java"])
      field(tools, name, "tools", problems, str, "a non-empty string");
  field(
    value,
    "timeoutMs",
    "index",
    problems,
    (x) => Number.isInteger(x) && (x as number) > 0,
    "a positive integer",
  );
  each(value.rules, "rules", problems, checkRule);
  each(value.operations, "operations", problems, checkOperation);
  problems.push(...checkFileCollisions(value.rules));
  return problems;
}

/** Each check's output file is named from its rule and its own identifier, so
    two checks whose names join to the same text (a repeated fault identifier,
    or rule `a` with fault `b-fault-c` against rule `a-fault-b` with fault
    `c`) would write and delete each other's trace and work directory. */
function checkFileCollisions(rules: unknown): string[] {
  if (!Array.isArray(rules)) return [];
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const [stem, owner] of checkNames(rules)) {
    const earlier = seen.get(stem);
    if (earlier !== undefined)
      problems.push(
        `${owner} and ${earlier} would share the output name ${stem}`,
      );
    else seen.set(stem, owner);
  }
  return problems;
}

/** The output name and a description of every check the rules plan. */
function* checkNames(rules: unknown[]): Generator<[string, string]> {
  for (const rule of rules) {
    if (!isRecord(rule) || typeof rule.id !== "string") continue;
    yield [`${rule.id}-witness-completion`, `the witness of rule ${rule.id}`];
    for (const property of strings(rule.safety))
      yield [`${rule.id}-safe-${property}`, `safety ${property} of ${rule.id}`];
    const faults = Array.isArray(rule.faults) ? rule.faults : [];
    for (const fault of faults)
      if (isRecord(fault) && typeof fault.id === "string")
        yield [
          `${rule.id}-fault-${fault.id}`,
          `fault ${fault.id} of ${rule.id}`,
        ];
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
