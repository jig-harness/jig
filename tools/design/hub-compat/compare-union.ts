// Scope: direction-aware comparison of JSON Schema `oneOf`/`anyOf` unions,
// including pairwise disjointness verification for changed `oneOf` unions so
// widening or editing a branch can never silently create overlapping matches.
import { isRecord } from "../../../lib/record.ts";
import {
  type CompareContext,
  checkValueDeclared,
  checkVariantDeclared,
  keepReplyRemedy,
  keepRequestRemedy,
  type SchemaIssue,
} from "./compare-gates.ts";
import type { SchemaObject } from "./compare-keywords.ts";
import type {
  JsonSchema,
  PrimitiveValue,
  VariantDiscriminator,
} from "./types.ts";

export type UnionKind = "oneOf" | "anyOf";

export interface UnionInfo {
  readonly kind: UnionKind;
  readonly branches: readonly JsonSchema[];
}

export type CompareNodeFn = (
  rawBefore: JsonSchema,
  rawAfter: JsonSchema,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
) => SchemaIssue[];

const PREFERRED_DISCRIMINATORS = [
  "kind",
  "view",
  "type",
  "event",
  "outcome",
  "state",
  "status",
  "act",
  "mode",
  "resultKind",
];

const same = (a: unknown, b: unknown): boolean => Bun.deepEquals(a, b, true);

function isPrimitiveValue(value: unknown): value is PrimitiveValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

export function resolveSchema(
  schema: JsonSchema,
  defs: Readonly<Record<string, JsonSchema>>,
  chain: Set<string> = new Set(),
): { schema: JsonSchema; ref?: string } {
  if (typeof schema === "boolean") return { schema };
  const ref = schema.$ref;
  if (typeof ref !== "string" || chain.has(ref)) return { schema };
  const target = defs[ref];
  if (target === undefined) return { schema, ref };
  chain.add(ref);
  const resolved = resolveSchema(target, defs, chain);
  return { schema: resolved.schema, ref: resolved.ref ?? ref };
}

function objectMap(value: unknown): Record<string, JsonSchema> {
  return isRecord(value) ? (value as Record<string, JsonSchema>) : {};
}

function stringSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((v): v is string => typeof v === "string"));
}

export function unionInfo(node: SchemaObject): UnionInfo | undefined {
  if (Array.isArray(node.oneOf)) {
    return { kind: "oneOf", branches: node.oneOf as JsonSchema[] };
  }
  if (Array.isArray(node.anyOf)) {
    return { kind: "anyOf", branches: node.anyOf as JsonSchema[] };
  }
  return undefined;
}

function constPropertyOf(
  prop: JsonSchema,
  defs: Readonly<Record<string, JsonSchema>>,
): PrimitiveValue | undefined {
  const resolved = resolveSchema(prop, defs).schema;
  if (typeof resolved === "boolean" || !Object.hasOwn(resolved, "const")) {
    return undefined;
  }
  return isPrimitiveValue(resolved.const) ? resolved.const : undefined;
}

function branchDiscriminator(
  branch: JsonSchema,
  defs: Readonly<Record<string, JsonSchema>>,
): VariantDiscriminator | undefined {
  const { schema } = resolveSchema(branch, defs);
  if (typeof schema === "boolean") return undefined;
  const candidates: VariantDiscriminator[] = [];
  for (const [field, prop] of Object.entries(objectMap(schema.properties))) {
    const val = constPropertyOf(prop, defs);
    if (val !== undefined) candidates.push({ field, value: val });
  }
  if (candidates.length === 0) return undefined;
  for (const preferred of PREFERRED_DISCRIMINATORS) {
    const hit = candidates.find((c) => c.field === preferred);
    if (hit !== undefined) return hit;
  }
  return candidates[0];
}

function isNullSchema(
  schema: JsonSchema,
  defs: Readonly<Record<string, JsonSchema>>,
): boolean {
  const { schema: resolved } = resolveSchema(schema, defs);
  if (typeof resolved === "boolean") return false;
  return resolved.type === "null" || resolved.const === null;
}

// --- Sound pairwise disjointness for `oneOf` branches ---

function valueJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return "number";
  return typeof value;
}

function normalizeJsonType(t: string): string {
  return t === "integer" ? "number" : t;
}

function possibleTypes(node: SchemaObject): Set<string> | undefined {
  if (typeof node.type === "string")
    return new Set([normalizeJsonType(node.type)]);
  if (Array.isArray(node.type)) {
    return new Set(
      node.type
        .filter((t): t is string => typeof t === "string")
        .map(normalizeJsonType),
    );
  }
  if (Object.hasOwn(node, "const")) return new Set([valueJsonType(node.const)]);
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return new Set(node.enum.map(valueJsonType));
  }
  return undefined;
}

function typesDisjoint(a: SchemaObject, b: SchemaObject): boolean {
  const ta = possibleTypes(a);
  const tb = possibleTypes(b);
  if (ta === undefined || tb === undefined) return false;
  for (const t of ta) {
    if (tb.has(t)) return false;
  }
  return true;
}

function closedValuesOf(node: SchemaObject): readonly unknown[] | undefined {
  if (Object.hasOwn(node, "const")) return [node.const];
  return Array.isArray(node.enum) ? node.enum : undefined;
}

function valuesDisjoint(a: SchemaObject, b: SchemaObject): boolean {
  const va = closedValuesOf(a);
  const vb = closedValuesOf(b);
  if (va === undefined || vb === undefined) return false;
  return !va.some((x) => vb.some((y) => Bun.deepEquals(x, y, false)));
}

function numericBounds(node: SchemaObject): { min?: number; max?: number } {
  const out: { min?: number; max?: number } = {};
  if (typeof node.const === "number")
    return { min: node.const, max: node.const };
  if (typeof node.minimum === "number") out.min = node.minimum;
  if (typeof node.maximum === "number") out.max = node.maximum;
  return out;
}

function numericDisjoint(a: SchemaObject, b: SchemaObject): boolean {
  const ta = possibleTypes(a);
  const tb = possibleTypes(b);
  if (!ta || !tb || ta.size !== 1 || tb.size !== 1) return false;
  if (!ta.has("number") || !tb.has("number")) return false;
  const ba = numericBounds(a);
  const bb = numericBounds(b);
  if (ba.max !== undefined && bb.min !== undefined && ba.max < bb.min) {
    return true;
  }
  return bb.max !== undefined && ba.min !== undefined && bb.max < ba.min;
}

function isObjectTyped(node: SchemaObject, outerIsObject: boolean): boolean {
  if (outerIsObject) return true;
  return node.type === "object";
}

function closedKeysDisjoint(
  a: SchemaObject,
  b: SchemaObject,
  reqA: ReadonlySet<string>,
  reqB: ReadonlySet<string>,
): boolean {
  const propsA = objectMap(a.properties);
  const propsB = objectMap(b.properties);
  if (a.additionalProperties === false && a.patternProperties === undefined) {
    for (const k of reqB) {
      if (!Object.hasOwn(propsA, k)) return true;
    }
  }
  if (b.additionalProperties === false && b.patternProperties === undefined) {
    for (const k of reqA) {
      if (!Object.hasOwn(propsB, k)) return true;
    }
  }
  return false;
}

function objectsDisjoint(
  a: SchemaObject,
  b: SchemaObject,
  defs: Readonly<Record<string, JsonSchema>>,
  outerRequired: ReadonlySet<string>,
  outerIsObject: boolean,
  depth: number,
): boolean {
  if (!isObjectTyped(a, outerIsObject) || !isObjectTyped(b, outerIsObject)) {
    return false;
  }
  const reqA = new Set([...outerRequired, ...stringSet(a.required)]);
  const reqB = new Set([...outerRequired, ...stringSet(b.required)]);
  if (closedKeysDisjoint(a, b, reqA, reqB)) return true;
  const propsA = objectMap(a.properties);
  const propsB = objectMap(b.properties);
  for (const key of reqA) {
    if (!reqB.has(key)) continue;
    const pa = propsA[key];
    const pb = propsB[key];
    if (
      pa !== undefined &&
      pb !== undefined &&
      areSchemasDisjoint(pa, pb, defs, new Set(), false, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Sound, deliberately simple check: returns `true` only when no JSON value can
 * satisfy both `rawA` and `rawB`, using only three proofs needed by the real
 * contract: disjoint JSON `type` (nullable/scalar unions), disjoint `const`/
 * `enum` values, or a shared required property whose schemas are disjoint.
 * Everything else returns `false` (fail-closed).
 */
export function areSchemasDisjoint(
  rawA: JsonSchema,
  rawB: JsonSchema,
  defs: Readonly<Record<string, JsonSchema>>,
  outerRequired: ReadonlySet<string> = new Set(),
  outerIsObject = false,
  depth = 0,
): boolean {
  if (depth > 8) return false;
  const a = resolveSchema(rawA, defs).schema;
  const b = resolveSchema(rawB, defs).schema;
  if (a === false || b === false) return true;
  if (a === true || b === true) return false;

  const ua = unionInfo(a);
  if (ua !== undefined) {
    return ua.branches.every((br) =>
      areSchemasDisjoint(br, b, defs, outerRequired, outerIsObject, depth + 1),
    );
  }
  const ub = unionInfo(b);
  if (ub !== undefined) {
    return ub.branches.every((br) =>
      areSchemasDisjoint(a, br, defs, outerRequired, outerIsObject, depth + 1),
    );
  }
  if (typesDisjoint(a, b) || valuesDisjoint(a, b) || numericDisjoint(a, b)) {
    return true;
  }
  return objectsDisjoint(a, b, defs, outerRequired, outerIsObject, depth);
}

// --- Deep resolved schema identity (so unchanged `oneOf`s never false-fail) ---

const SKIP_IDENTITY_KEYS = new Set([
  "$schema",
  "$id",
  "$defs",
  "title",
  "description",
  "$comment",
  "default",
  "examples",
]);

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
]);

const SCHEMA_ARRAY_KEYS = new Set(["oneOf", "anyOf", "allOf", "prefixItems"]);

const SINGLE_SCHEMA_KEYS = new Set([
  "items",
  "additionalProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "unevaluatedProperties",
  "unevaluatedItems",
]);

function hasRefSiblings(node: JsonSchema): boolean {
  if (typeof node === "boolean" || typeof node.$ref !== "string") return false;
  return Object.keys(node).some(
    (k) => k !== "$ref" && !SKIP_IDENTITY_KEYS.has(k),
  );
}

function sameSchemaMap(
  a: unknown,
  b: unknown,
  beforeDefs: Readonly<Record<string, JsonSchema>>,
  afterDefs: Readonly<Record<string, JsonSchema>>,
  visited: Set<string>,
): boolean {
  if (!isRecord(a) || !isRecord(b)) return same(a, b);
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every(
    (key) =>
      Object.hasOwn(b, key) &&
      sameResolvedSchema(
        a[key] as JsonSchema,
        b[key] as JsonSchema,
        beforeDefs,
        afterDefs,
        visited,
      ),
  );
}

function sameSchemaArray(
  a: unknown,
  b: unknown,
  beforeDefs: Readonly<Record<string, JsonSchema>>,
  afterDefs: Readonly<Record<string, JsonSchema>>,
  visited: Set<string>,
): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  return a.every((v, i) =>
    sameResolvedSchema(
      v as JsonSchema,
      b[i] as JsonSchema,
      beforeDefs,
      afterDefs,
      visited,
    ),
  );
}

function sameSchemaKeyword(
  key: string,
  va: unknown,
  vb: unknown,
  beforeDefs: Readonly<Record<string, JsonSchema>>,
  afterDefs: Readonly<Record<string, JsonSchema>>,
  visited: Set<string>,
): boolean {
  if (SCHEMA_MAP_KEYS.has(key)) {
    return sameSchemaMap(va, vb, beforeDefs, afterDefs, visited);
  }
  if (SCHEMA_ARRAY_KEYS.has(key)) {
    return sameSchemaArray(va, vb, beforeDefs, afterDefs, visited);
  }
  if (
    SINGLE_SCHEMA_KEYS.has(key) &&
    (typeof va === "boolean" || isRecord(va)) &&
    (typeof vb === "boolean" || isRecord(vb))
  ) {
    return sameResolvedSchema(
      va as JsonSchema,
      vb as JsonSchema,
      beforeDefs,
      afterDefs,
      visited,
    );
  }
  return same(va, vb);
}

function sameResolvedObject(
  a: SchemaObject,
  b: SchemaObject,
  beforeDefs: Readonly<Record<string, JsonSchema>>,
  afterDefs: Readonly<Record<string, JsonSchema>>,
  visited: Set<string>,
): boolean {
  const keysA = Object.keys(a).filter((k) => !SKIP_IDENTITY_KEYS.has(k));
  const keysB = Object.keys(b).filter((k) => !SKIP_IDENTITY_KEYS.has(k));
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (key) =>
      Object.hasOwn(b, key) &&
      sameSchemaKeyword(key, a[key], b[key], beforeDefs, afterDefs, visited),
  );
}

function sameResolvedSchema(
  a: JsonSchema,
  b: JsonSchema,
  beforeDefs: Readonly<Record<string, JsonSchema>>,
  afterDefs: Readonly<Record<string, JsonSchema>>,
  visited: Set<string>,
): boolean {
  if (hasRefSiblings(a) || hasRefSiblings(b)) return false;
  const ra = resolveSchema(a, beforeDefs);
  const rb = resolveSchema(b, afterDefs);
  if (ra.ref !== undefined && rb.ref !== undefined) {
    const pair = `${ra.ref}|${rb.ref}`;
    if (visited.has(pair)) return true;
    visited = new Set(visited);
    visited.add(pair);
  }
  if (typeof ra.schema === "boolean" || typeof rb.schema === "boolean") {
    return ra.schema === rb.schema;
  }
  return sameResolvedObject(
    ra.schema,
    rb.schema,
    beforeDefs,
    afterDefs,
    visited,
  );
}

function branchesIdentical(
  beforeBranches: readonly JsonSchema[],
  afterBranches: readonly JsonSchema[],
  beforeDefs: Readonly<Record<string, JsonSchema>>,
  afterDefs: Readonly<Record<string, JsonSchema>>,
): boolean {
  if (beforeBranches.length !== afterBranches.length) return false;
  return beforeBranches.every((b, idx) => {
    const a = afterBranches[idx];
    return (
      a !== undefined &&
      sameResolvedSchema(b, a, beforeDefs, afterDefs, new Set())
    );
  });
}

// --- Union matching and reporting ---

interface UnionState {
  readonly beforeBranches: readonly JsonSchema[];
  readonly afterBranches: readonly JsonSchema[];
  readonly beforeDiscs: readonly (VariantDiscriminator | undefined)[];
  readonly afterDiscs: readonly (VariantDiscriminator | undefined)[];
  readonly matchedBefore: Set<number>;
  readonly matchedAfter: Set<number>;
}

function matchDiscriminatedBranches(
  state: UnionState,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
  compareNode: CompareNodeFn,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  for (let i = 0; i < state.beforeBranches.length; i++) {
    const bd = state.beforeDiscs[i];
    const bBranch = state.beforeBranches[i];
    if (bd === undefined || bBranch === undefined) continue;
    const j = state.afterDiscs.findIndex(
      (ad, idx) =>
        !state.matchedAfter.has(idx) &&
        ad !== undefined &&
        ad.field === bd.field &&
        same(ad.value, bd.value),
    );
    const aBranch = j >= 0 ? state.afterBranches[j] : undefined;
    if (j < 0 || aBranch === undefined) continue;
    state.matchedBefore.add(i);
    state.matchedAfter.add(j);
    const branchPath = `${path}[${bd.field}=${JSON.stringify(bd.value)}]`;
    issues.push(...compareNode(bBranch, aBranch, branchPath, ctx, visited));
  }
  return issues;
}

function matchCompatibleBranches(
  state: UnionState,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
  compareNode: CompareNodeFn,
): void {
  for (let i = 0; i < state.beforeBranches.length; i++) {
    const bBranch = state.beforeBranches[i];
    if (state.matchedBefore.has(i) || bBranch === undefined) continue;
    const j = state.afterBranches.findIndex(
      (a, idx) =>
        !state.matchedAfter.has(idx) &&
        compareNode(bBranch, a, path, ctx, new Set(visited)).length === 0,
    );
    if (j >= 0) {
      state.matchedBefore.add(i);
      state.matchedAfter.add(j);
    }
  }
}

function pairSingleUnmatched(
  state: UnionState,
  unmatchedBefore: readonly number[],
  unmatchedAfter: readonly number[],
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
  compareNode: CompareNodeFn,
): SchemaIssue[] | undefined {
  if (unmatchedBefore.length !== 1 || unmatchedAfter.length !== 1) {
    return undefined;
  }
  const i = unmatchedBefore[0];
  const j = unmatchedAfter[0];
  if (i === undefined || j === undefined) return undefined;
  const b = state.beforeBranches[i];
  const a = state.afterBranches[j];
  if (b === undefined || a === undefined) return undefined;
  state.matchedBefore.add(i);
  state.matchedAfter.add(j);
  return compareNode(b, a, path, ctx, visited);
}

function unmatchedBeforeIssue(
  disc: VariantDiscriminator | undefined,
  index: number,
  path: string,
  ctx: CompareContext,
): SchemaIssue {
  const label = disc
    ? `${disc.field}=${JSON.stringify(disc.value)}`
    : `alternative ${index + 1}`;
  if (ctx.direction === "machine-to-hub") {
    return {
      path,
      problem: `accepted request alternative (${label}) was removed or narrowed`,
      remedy: keepRequestRemedy(ctx, `keep accepting ${label} at ${path}`),
    };
  }
  return {
    path,
    problem: `hub answer alternative (${label}) was removed or changed`,
    remedy: keepReplyRemedy(ctx, `keep ${label} at ${path}`),
  };
}

function reportUnmatchedBefore(
  state: UnionState,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
  compareNode: CompareNodeFn,
): SchemaIssue[] {
  const unmatchedBefore = state.beforeBranches
    .map((_, idx) => idx)
    .filter((idx) => !state.matchedBefore.has(idx));
  const unmatchedAfter = state.afterBranches
    .map((_, idx) => idx)
    .filter((idx) => !state.matchedAfter.has(idx));
  const paired = pairSingleUnmatched(
    state,
    unmatchedBefore,
    unmatchedAfter,
    path,
    ctx,
    visited,
    compareNode,
  );
  if (paired !== undefined) return paired;
  return unmatchedBefore.map((i) =>
    unmatchedBeforeIssue(state.beforeDiscs[i], i, path, ctx),
  );
}

function checkOneNewAfterBranch(
  branch: JsonSchema,
  disc: VariantDiscriminator | undefined,
  index: number,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (isNullSchema(branch, ctx.afterDefs)) {
    return checkValueDeclared(
      ctx,
      path,
      null,
      `undeclared null alternative added to hub answer at ${path}`,
    );
  }
  const resolved = resolveSchema(branch, ctx.afterDefs).schema;
  if (typeof resolved !== "boolean" && Object.hasOwn(resolved, "const")) {
    return checkValueDeclared(
      ctx,
      path,
      resolved.const,
      `undeclared new value ${JSON.stringify(resolved.const)} added to hub answer`,
    );
  }
  const label = disc
    ? `${disc.field}=${JSON.stringify(disc.value)}`
    : `alternative ${index + 1}`;
  return checkVariantDeclared(ctx, path, disc, label);
}

function reportNewAfterBranches(
  state: UnionState,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (ctx.direction !== "hub-to-machine") return [];
  const issues: SchemaIssue[] = [];
  for (let j = 0; j < state.afterBranches.length; j++) {
    const branch = state.afterBranches[j];
    if (state.matchedAfter.has(j) || branch === undefined) continue;
    const issue = checkOneNewAfterBranch(
      branch,
      state.afterDiscs[j],
      j,
      path,
      ctx,
    );
    if (issue !== undefined) issues.push(issue);
  }
  return issues;
}

function checkUnionKindChange(
  beforeKind: UnionKind | undefined,
  afterKind: UnionKind | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (
    ctx.direction === "machine-to-hub" &&
    beforeKind === "anyOf" &&
    afterKind === "oneOf"
  ) {
    return [
      {
        path,
        problem: "request union narrowed from anyOf to oneOf",
        remedy: keepRequestRemedy(ctx, `keep anyOf at ${path}`),
      },
    ];
  }
  if (
    ctx.direction === "hub-to-machine" &&
    beforeKind === "oneOf" &&
    afterKind === "anyOf"
  ) {
    return [
      {
        path,
        problem: "hub answer union widened from oneOf to anyOf",
        remedy: keepReplyRemedy(ctx, `keep oneOf at ${path}`),
      },
    ];
  }
  return [];
}

function findOverlappingPair(
  branches: readonly JsonSchema[],
  defs: Readonly<Record<string, JsonSchema>>,
  outerRequired: ReadonlySet<string>,
  outerIsObject: boolean,
): [number, number] | undefined {
  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      const a = branches[i];
      const b = branches[j];
      if (
        a !== undefined &&
        b !== undefined &&
        !areSchemasDisjoint(a, b, defs, outerRequired, outerIsObject)
      ) {
        return [i, j];
      }
    }
  }
  return undefined;
}

function checkReaderOneOfDisjoint(
  beforeBranches: readonly JsonSchema[],
  afterBranches: readonly JsonSchema[],
  beforeKind: UnionKind | undefined,
  afterKind: UnionKind | undefined,
  outerRequired: ReadonlySet<string>,
  outerIsObject: boolean,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (
    beforeKind === afterKind &&
    branchesIdentical(
      beforeBranches,
      afterBranches,
      ctx.beforeDefs,
      ctx.afterDefs,
    )
  ) {
    return [];
  }
  if (ctx.direction === "machine-to-hub" && afterKind === "oneOf") {
    const pair = findOverlappingPair(
      afterBranches,
      ctx.afterDefs,
      outerRequired,
      outerIsObject,
    );
    if (pair === undefined) return [];
    return [
      {
        path,
        problem: `changed oneOf request alternatives ${pair[0] + 1} and ${pair[1] + 1} may overlap and reject messages from older machines`,
        remedy: keepRequestRemedy(
          ctx,
          `make oneOf alternatives mutually exclusive or use anyOf at ${path}`,
        ),
      },
    ];
  }
  if (ctx.direction === "hub-to-machine" && beforeKind === "oneOf") {
    const pair = findOverlappingPair(
      beforeBranches,
      ctx.beforeDefs,
      outerRequired,
      outerIsObject,
    );
    if (pair === undefined) return [];
    return [
      {
        path,
        problem: `changed oneOf hub answer has potentially overlapping alternatives ${pair[0] + 1} and ${pair[1] + 1} in ${ctx.releaseId}`,
        remedy: keepReplyRemedy(
          ctx,
          `keep the oneOf branches unchanged at ${path}`,
        ),
      },
    ];
  }
  return [];
}

export interface UnionCompareOptions {
  readonly beforeBranches: readonly JsonSchema[];
  readonly afterBranches: readonly JsonSchema[];
  readonly beforeKind?: UnionKind;
  readonly afterKind?: UnionKind;
  readonly outerRequired?: ReadonlySet<string>;
  readonly outerIsObject?: boolean;
}

export function compareUnions(
  opts: UnionCompareOptions,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
  compareNode: CompareNodeFn,
): SchemaIssue[] {
  const state: UnionState = {
    beforeBranches: opts.beforeBranches,
    afterBranches: opts.afterBranches,
    beforeDiscs: opts.beforeBranches.map((b) =>
      branchDiscriminator(b, ctx.beforeDefs),
    ),
    afterDiscs: opts.afterBranches.map((a) =>
      branchDiscriminator(a, ctx.afterDefs),
    ),
    matchedBefore: new Set(),
    matchedAfter: new Set(),
  };
  const issues = [
    ...checkUnionKindChange(opts.beforeKind, opts.afterKind, path, ctx),
    ...checkReaderOneOfDisjoint(
      opts.beforeBranches,
      opts.afterBranches,
      opts.beforeKind,
      opts.afterKind,
      opts.outerRequired ?? new Set(),
      opts.outerIsObject ?? false,
      path,
      ctx,
    ),
    ...matchDiscriminatedBranches(state, path, ctx, visited, compareNode),
  ];
  matchCompatibleBranches(state, path, ctx, visited, compareNode);
  issues.push(...reportUnmatchedBefore(state, path, ctx, visited, compareNode));
  issues.push(...reportNewAfterBranches(state, path, ctx));
  return issues;
}
