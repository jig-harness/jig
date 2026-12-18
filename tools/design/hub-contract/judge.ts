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
 * `{ "$type": "string" }` and `{ "$pattern": "^[0-9a-f]{32}$" }`.
 */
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

/** A matcher's single `$` key, if the expected value is a matcher. */
function matcher(expected: unknown): [string, unknown] | undefined {
  if (!isRecord(expected)) return undefined;
  const keys = Object.keys(expected);
  const key = keys[0];
  if (keys.length !== 1 || key === undefined || !key.startsWith("$"))
    return undefined;
  return [key, expected[key]];
}

/** Whether an expected value is well formed: every matcher is known. */
export function matcherIssues(expected: unknown, path: string): string[] {
  const found = matcher(expected);
  if (found) {
    const [key, arg] = found;
    if (key === "$type" && typeof arg === "string" && TYPES.includes(arg))
      return [];
    if (key === "$pattern" && typeof arg === "string") return [];
    return [`${path}: unknown matcher ${show(expected)}`];
  }
  if (Array.isArray(expected))
    return expected.flatMap((item, i) => matcherIssues(item, `${path}[${i}]`));
  if (isRecord(expected))
    return Object.entries(expected).flatMap(([k, v]) =>
      matcherIssues(v, `${path}.${k}`),
    );
  return [];
}

function matchMatcher(
  key: string,
  arg: unknown,
  actual: unknown,
  path: string,
): string[] {
  if (key === "$type")
    return typeOf(actual) === arg
      ? []
      : [`${path}: expected a ${String(arg)}, got ${show(actual)}`];
  if (typeof actual !== "string")
    return [
      `${path}: expected a string matching ${String(arg)}, got ${show(actual)}`,
    ];
  return new RegExp(String(arg), "u").test(actual)
    ? []
    : [`${path}: ${show(actual)} does not match ${String(arg)}`];
}

/** Every difference between an expected value and the actual one. */
export function match(
  expected: unknown,
  actual: unknown,
  path: string,
): string[] {
  const found = matcher(expected);
  if (found) return matchMatcher(found[0], found[1], actual, path);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual))
      return [`${path}: expected an array, got ${show(actual)}`];
    if (actual.length !== expected.length)
      return [
        `${path}: expected ${expected.length} items, got ${actual.length}`,
      ];
    return expected.flatMap((item, i) =>
      match(item, actual[i], `${path}[${i}]`),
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
        match(v, actual[k], `${path}.${k}`),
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

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The records a request changed, as `table/key` → the record afterwards. */
export function changes(
  before: HubState,
  after: HubState,
): Map<string, unknown> {
  const changed = new Map<string, unknown>();
  const tables = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const table of [...tables].sort()) {
    const was = before[table] ?? {};
    const now = after[table] ?? {};
    const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
    for (const key of [...keys].sort()) {
      const record = key in now ? now[key] : null;
      if (!same(was[key] ?? null, record))
        changed.set(`${table}/${key}`, record);
    }
  }
  return changed;
}

function stateIssues(
  expected: Record<string, unknown>,
  before: HubState,
  after: HubState,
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
    issues.push(...match(record, changed.get(path), `state ${path}`));
  }
  return issues;
}

function effectIssues(
  expectation: Expectation,
  effects: readonly Effect[],
): string[] {
  const forbidden = new Set(expectation.forbidden);
  return [
    ...effects
      .filter((effect) => forbidden.has(effect.kind))
      .map((effect) => `effects: forbidden ${effect.kind} ${show(effect)}`),
    ...match(expectation.effects, effects, "effects"),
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
  return [
    ...(observation.status === expectation.status
      ? []
      : [`status: expected ${expectation.status}, got ${observation.status}`]),
    ...match(expectation.reply, observation.reply, "reply"),
    ...stateIssues(expectation.state, before, observation.state),
    ...effectIssues(expectation, observation.effects),
  ];
}
