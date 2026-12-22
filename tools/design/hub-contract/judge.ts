/**
 * The judge of the hosted Hub's independent contract cases
 * (design/hub-contract-cases/). It compares what a subject did with one
 * request (its status, reply, state change and effects) against the case's
 * handwritten expectations, and names every difference.
 *
 * Expectations are closed: an object must carry exactly the expected keys,
 * a value must have the expected type as well as the expected value, every
 * table entry the subject changed must be expected, and the effects must
 * match in order. Two matchers stand for a value the Hub chooses:
 * `{ "$type": "string" }` and `{ "$pattern": "^[0-9a-f]{32}$" }`; either may
 * add `"$as": "<name>"`, so every value matched under that name must be the
 * same one. A `$sha256Of` matcher checks the hex digest of a bound string.
 */
import { createHash } from "node:crypto";
import { canonical } from "../../../design/hub-storage/replay-delivery.ts";
import { isRecord } from "../../../lib/record.ts";

/** The Hub's durable state as tables of records keyed by identity. */
export type HubState = Record<string, Record<string, unknown>>;

/** One externally visible effect: a recovery-log append, a feed event, a launch. */
export interface Effect {
  readonly kind: string;
  readonly [field: string]: unknown;
}

/** What a subject did with one request. */
export interface Observation {
  readonly status: number;
  readonly reply: unknown;
  readonly state: HubState;
  readonly effects: readonly Effect[];
}

export interface Expectation {
  readonly status: number;
  readonly reply: unknown;
  /** The changed records, as `table/key` → the record afterwards (`null`: removed). */
  readonly state: Record<string, unknown>;
  readonly effects: readonly unknown[];
  /** Effect kinds the request must never produce. */
  readonly forbidden: readonly string[];
}

const TYPES = ["string", "integer", "boolean", "null", "object", "array"];

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? "integer" : "number";
  return typeof value;
}

function show(value: unknown): string {
  return value === undefined ? "nothing" : JSON.stringify(value);
}

const MATCHER_KEYS = ["$type", "$pattern", "$as"];

/** The matcher an expected value is, if every key it has starts with `$`. */
function matcher(expected: unknown): Record<string, unknown> | undefined {
  if (!isRecord(expected)) return undefined;
  const keys = Object.keys(expected);
  return keys.length > 0 && keys.every((key) => key.startsWith("$"))
    ? expected
    : undefined;
}

function matcherWellFormed(m: Record<string, unknown>): boolean {
  const { $type: type, $pattern: pattern, $as: name } = m;
  if ("$sha256Of" in m)
    return typeof m.$sha256Of === "string" && Object.keys(m).length === 1;
  return (
    Object.keys(m).every((key) => MATCHER_KEYS.includes(key)) &&
    (type === undefined) !== (pattern === undefined) &&
    (type === undefined ||
      (typeof type === "string" && TYPES.includes(type))) &&
    (pattern === undefined || typeof pattern === "string") &&
    (name === undefined || typeof name === "string")
  );
}

/** Whether an expected value is well formed: every matcher is known. */
export function matcherIssues(expected: unknown, path: string): string[] {
  const found = matcher(expected);
  if (found)
    return matcherWellFormed(found)
      ? []
      : [`${path}: unknown matcher ${show(expected)}`];
  if (Array.isArray(expected))
    return expected.flatMap((item, i) => matcherIssues(item, `${path}[${i}]`));
  if (isRecord(expected))
    return Object.entries(expected).flatMap(([k, v]) =>
      matcherIssues(v, `${path}.${k}`),
    );
  return [];
}

const PATTERN_SAMPLE = /^\^?\[([^\]]+)\](?:\{(\d+)(?:,\d+)?\})?\$?$/u;

const SAMPLE_BY_TYPE: Record<string, unknown> = {
  string: "x",
  integer: 1,
  boolean: true,
  null: null,
  object: {},
  array: [],
};

/** A string matching `pattern`, for a matcher checked against a schema. */
function patternSample(pattern: string): string {
  const match = PATTERN_SAMPLE.exec(pattern);
  const first = match?.[1]?.[0];
  if (match !== null && first !== undefined && first !== "^") {
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (Number.isSafeInteger(count) && count > 0 && count <= 4096)
      return first.repeat(count);
  }
  const regex = new RegExp(pattern, "u");
  for (const candidate of [
    "x",
    "l",
    "0",
    "a",
    "A",
    "0".repeat(32),
    "a".repeat(32),
    "A".repeat(8),
    "x".repeat(64),
  ])
    if (regex.test(candidate)) return candidate;
  return "x";
}

function matcherSample(m: Record<string, unknown>): unknown {
  if (typeof m.$sha256Of === "string") return "0".repeat(64);
  if (typeof m.$pattern === "string") return patternSample(m.$pattern);
  const type = m.$type;
  return typeof type === "string" && Object.hasOwn(SAMPLE_BY_TYPE, type)
    ? SAMPLE_BY_TYPE[type]
    : null;
}

/**
 * An expectation with every matcher replaced by a sample value of its kind, so
 * a schema can check the rest of it.
 */
export function concrete(expected: unknown): unknown {
  const found = matcher(expected);
  if (found) return matcherSample(found);
  if (Array.isArray(expected)) return expected.map(concrete);
  if (isRecord(expected))
    return Object.fromEntries(
      Object.entries(expected).map(([key, value]) => [key, concrete(value)]),
    );
  return expected;
}

/**
 * Values a case names with `$as`: the first value matched under a name binds
 * it, and every later one under that name must equal it, so a reply and the
 * state it describes must carry the same identifier.
 */
export type Bindings = Map<string, unknown>;

function matchShape(
  m: Record<string, unknown>,
  actual: unknown,
  path: string,
): string[] {
  if (m.$type !== undefined)
    return typeOf(actual) === m.$type
      ? []
      : [`${path}: expected a ${String(m.$type)}, got ${show(actual)}`];
  const pattern = String(m.$pattern);
  if (typeof actual !== "string")
    return [
      `${path}: expected a string matching ${pattern}, got ${show(actual)}`,
    ];
  return new RegExp(pattern, "u").test(actual)
    ? []
    : [`${path}: ${show(actual)} does not match ${pattern}`];
}

function matchMatcher(
  m: Record<string, unknown>,
  actual: unknown,
  path: string,
  bindings: Bindings,
): string[] {
  const digestOf = m.$sha256Of;
  if (typeof digestOf === "string") {
    const bound = bindings.get(digestOf);
    return typeof bound === "string" &&
      createHash("sha256").update(bound).digest("hex") === actual
      ? []
      : [`${path}: expected the SHA-256 digest of ${digestOf}`];
  }
  const issues = matchShape(m, actual, path);
  const name = m.$as;
  if (issues.length > 0 || typeof name !== "string") return issues;
  if (!bindings.has(name)) {
    bindings.set(name, actual);
    return [];
  }
  const bound = bindings.get(name);
  return same(bound, actual)
    ? []
    : [`${path}: expected ${show(bound)} as ${name}, got ${show(actual)}`];
}

/** Every difference between an expected value and the actual one. */
export function match(
  expected: unknown,
  actual: unknown,
  path: string,
  bindings: Bindings = new Map(),
): string[] {
  const found = matcher(expected);
  if (found) return matchMatcher(found, actual, path, bindings);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual))
      return [`${path}: expected an array, got ${show(actual)}`];
    if (actual.length !== expected.length)
      return [
        `${path}: expected ${expected.length} items, got ${actual.length}`,
      ];
    return expected.flatMap((item, i) =>
      match(item, actual[i], `${path}[${i}]`, bindings),
    );
  }
  if (isRecord(expected)) {
    if (!isRecord(actual))
      return [`${path}: expected an object, got ${show(actual)}`];
    const extra = Object.keys(actual)
      .filter((k) => !(k in expected))
      .map((k) => `${path}.${k}: unexpected field ${show(actual[k])}`);
    return [
      ...Object.entries(expected).flatMap(([k, v]) =>
        match(v, actual[k], `${path}.${k}`, bindings),
      ),
      ...extra,
    ];
  }
  if (typeOf(expected) !== typeOf(actual))
    return [
      `${path}: expected ${typeOf(expected)} ${show(expected)}, got ${typeOf(actual)} ${show(actual)}`,
    ];
  return expected === actual
    ? []
    : [`${path}: expected ${show(expected)}, got ${show(actual)}`];
}

/** Equal as JSON values, whatever the order of their keys. */
function same(a: unknown, b: unknown): boolean {
  return canonical(a ?? null) === canonical(b ?? null);
}

/** The records a request changed, as `table/key` → the record afterwards. */
export function changes(
  before: HubState,
  after: HubState,
): Map<string, unknown> {
  const changed = new Map<string, unknown>();
  const tables = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const table of [...tables].sort((a, b) => a.localeCompare(b))) {
    const was = before[table] ?? {};
    const now = after[table] ?? {};
    const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
    for (const key of [...keys].sort((a, b) => a.localeCompare(b))) {
      const had = key in was;
      const has = key in now;
      const record = has ? now[key] : null;
      if (!had || !has || !same(was[key] ?? null, record))
        changed.set(`${table}/${key}`, record);
    }
  }
  return changed;
}

function stateIssues(
  expected: Record<string, unknown>,
  before: HubState,
  after: HubState,
  bindings: Bindings,
): string[] {
  const changed = changes(before, after);
  const issues: string[] = [];
  for (const [path, record] of changed)
    if (!(path in expected))
      issues.push(`state ${path}: unexpected change to ${show(record)}`);
  for (const [path, record] of Object.entries(expected)) {
    if (!changed.has(path)) {
      issues.push(
        `state ${path}: expected a change to ${show(record)}, found none`,
      );
      continue;
    }
    issues.push(...match(record, changed.get(path), `state ${path}`, bindings));
  }
  return issues;
}

function effectIssues(
  expectation: Expectation,
  effects: readonly Effect[],
  bindings: Bindings,
): string[] {
  const forbidden = new Set(expectation.forbidden);
  return [
    ...effects
      .filter((effect) => forbidden.has(effect.kind))
      .map((effect) => `effects: forbidden ${effect.kind} ${show(effect)}`),
    ...match(expectation.effects, effects, "effects", bindings),
  ];
}

/**
 * Every way an observation departs from its expectation. `before` is the
 * case's given state: the judge derives the state change from it.
 */
export function judge(
  expectation: Expectation,
  before: HubState,
  observation: Observation,
): string[] {
  const bindings: Bindings = new Map();
  return [
    ...(observation.status === expectation.status
      ? []
      : [`status: expected ${expectation.status}, got ${observation.status}`]),
    ...match(expectation.reply, observation.reply, "reply", bindings),
    ...stateIssues(expectation.state, before, observation.state, bindings),
    ...effectIssues(expectation, observation.effects, bindings),
  ];
}
