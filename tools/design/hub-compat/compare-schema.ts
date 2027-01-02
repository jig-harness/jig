// Scope: direction-aware JSON Schema compatibility comparison for hosted-hub
// wire messages. Resolves $refs, matches discriminated unions, and compares
// object, array, and boolean/combinator shapes.
import { isRecord } from "../../../lib/record.ts";
import {
  type CompareContext,
  checkFieldDeclared,
  checkValueDeclared,
  checkVariantDeclared,
  keepReplyRemedy,
  keepRequestRemedy,
  type SchemaIssue,
} from "./compare-gates.ts";
import {
  compareConstraints,
  compareTypesAndEnums,
  compareUnknownKeywords,
  type SchemaObject,
} from "./compare-keywords.ts";
import type {
  JsonSchema,
  PrimitiveValue,
  VariantDiscriminator,
} from "./types.ts";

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

function resolveSchema(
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

function unionBranches(node: SchemaObject): readonly JsonSchema[] | undefined {
  if (Array.isArray(node.oneOf)) return node.oneOf as JsonSchema[];
  if (Array.isArray(node.anyOf)) return node.anyOf as JsonSchema[];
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

function compareUnions(
  beforeBranches: readonly JsonSchema[],
  afterBranches: readonly JsonSchema[],
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const state: UnionState = {
    beforeBranches,
    afterBranches,
    beforeDiscs: beforeBranches.map((b) =>
      branchDiscriminator(b, ctx.beforeDefs),
    ),
    afterDiscs: afterBranches.map((a) => branchDiscriminator(a, ctx.afterDefs)),
    matchedBefore: new Set(),
    matchedAfter: new Set(),
  };
  const issues = matchDiscriminatedBranches(state, path, ctx, visited);
  matchCompatibleBranches(state, path, ctx, visited);
  issues.push(...reportUnmatchedBefore(state, path, ctx, visited));
  issues.push(...reportNewAfterBranches(state, path, ctx));
  return issues;
}

function removedPropertyIssue(
  key: string,
  childPath: string,
  afterOpen: boolean,
  ctx: CompareContext,
): SchemaIssue[] {
  if (ctx.direction === "machine-to-hub") {
    if (afterOpen) return [];
    return [
      {
        path: childPath,
        problem: `request field "${key}" was removed`,
        remedy: keepRequestRemedy(
          ctx,
          `keep accepting optional field "${key}"`,
        ),
      },
    ];
  }
  return [
    {
      path: childPath,
      problem: `hub answer field "${key}" was removed`,
      remedy: keepReplyRemedy(ctx, `keep field "${key}" in the answer`),
    },
  ];
}

function requirednessIssue(
  key: string,
  childPath: string,
  wasReq: boolean,
  isReq: boolean,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (ctx.direction === "machine-to-hub") {
    return isReq && !wasReq
      ? {
          path: childPath,
          problem: `optional request field "${key}" became required`,
          remedy: keepRequestRemedy(ctx, `keep field "${key}" optional`),
        }
      : undefined;
  }
  return wasReq && !isReq
    ? {
        path: childPath,
        problem: `required hub answer field "${key}" became optional`,
        remedy: keepReplyRemedy(ctx, `keep field "${key}" required`),
      }
    : undefined;
}

function compareExistingProperty(
  key: string,
  oldChild: JsonSchema,
  newChild: JsonSchema | undefined,
  wasReq: boolean,
  isReq: boolean,
  afterOpen: boolean,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const childPath = `${path}.${key}`;
  if (newChild === undefined) {
    return removedPropertyIssue(key, childPath, afterOpen, ctx);
  }
  const reqIssue = requirednessIssue(key, childPath, wasReq, isReq, ctx);
  const childIssues = compareNode(oldChild, newChild, childPath, ctx, visited);
  return reqIssue !== undefined ? [reqIssue, ...childIssues] : childIssues;
}

function compareNewProperty(
  key: string,
  newChild: JsonSchema,
  isReq: boolean,
  beforeClosed: boolean,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  const childPath = `${path}.${key}`;
  if (ctx.direction === "machine-to-hub") {
    if (isReq) {
      return {
        path: childPath,
        problem: `new required request field "${key}" would reject older machines`,
        remedy: keepRequestRemedy(ctx, `make "${key}" optional`),
      };
    }
    if (!beforeClosed && newChild !== true) {
      return {
        path: childPath,
        problem: `new request field "${key}" restricts previously open additionalProperties`,
        remedy: keepRequestRemedy(
          ctx,
          `do not restrict "${key}" on an open object`,
        ),
      };
    }
    return undefined;
  }
  if (isReq) {
    return {
      path: childPath,
      problem: `new required field "${key}" added to hub answer (older machines refuse unknown keys and a gated field must be optional on this version)`,
      remedy: `make "${key}" optional, gate it behind a capability, message version, or opt-in header, and declare it in packages/protocol/compatibility/declared-additions.json, or bump the message version`,
    };
  }
  return checkFieldDeclared(ctx, childPath, key);
}

function checkAdditionalPropsToggle(
  beforeVal: unknown,
  afterVal: unknown,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (ctx.direction === "machine-to-hub") {
    return beforeVal !== false && afterVal === false
      ? {
          path,
          problem: "request object now refuses additionalProperties",
          remedy: keepRequestRemedy(
            ctx,
            `keep accepting additionalProperties at ${path}`,
          ),
        }
      : undefined;
  }
  return beforeVal === false && afterVal !== false
    ? {
        path,
        problem:
          "hub answer object opened additionalProperties (older machines refuse unknown keys)",
        remedy: keepReplyRemedy(
          ctx,
          `keep additionalProperties: false at ${path}`,
        ),
      }
    : undefined;
}

function compareAdditionalPropsSchema(
  beforeVal: unknown,
  afterVal: unknown,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  if (!isRecord(beforeVal) && !isRecord(afterVal)) return [];
  const oldAdd = (beforeVal ?? true) as JsonSchema;
  const newAdd = (afterVal ?? true) as JsonSchema;
  if (oldAdd === false || newAdd === false) return [];
  return compareNode(oldAdd, newAdd, `${path}.*`, ctx, visited);
}

function comparePropertyNames(
  beforeVal: unknown,
  afterVal: unknown,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  if (beforeVal === undefined && afterVal === undefined) return [];
  return compareNode(
    (beforeVal ?? true) as JsonSchema,
    (afterVal ?? true) as JsonSchema,
    `${path}.<key>`,
    ctx,
    visited,
  );
}

function compareAdditionalProps(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const toggle = checkAdditionalPropsToggle(
    before.additionalProperties,
    after.additionalProperties,
    path,
    ctx,
  );
  return [
    ...(toggle !== undefined ? [toggle] : []),
    ...compareAdditionalPropsSchema(
      before.additionalProperties,
      after.additionalProperties,
      path,
      ctx,
      visited,
    ),
    ...comparePropertyNames(
      before.propertyNames,
      after.propertyNames,
      path,
      ctx,
      visited,
    ),
  ];
}

function compareBareRequired(
  oldReq: ReadonlySet<string>,
  newReq: ReadonlySet<string>,
  oldProps: Readonly<Record<string, JsonSchema>>,
  newProps: Readonly<Record<string, JsonSchema>>,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (ctx.direction === "machine-to-hub") {
    for (const key of newReq) {
      if (
        oldReq.has(key) ||
        Object.hasOwn(oldProps, key) ||
        Object.hasOwn(newProps, key)
      ) {
        continue;
      }
      issues.push({
        path: `${path}.${key}`,
        problem: `required request field "${key}" added`,
        remedy: keepRequestRemedy(ctx, `do not require "${key}"`),
      });
    }
    return issues;
  }
  for (const key of oldReq) {
    if (newReq.has(key) || Object.hasOwn(oldProps, key)) continue;
    issues.push({
      path: `${path}.${key}`,
      problem: `required hub answer field "${key}" is no longer required`,
      remedy: keepReplyRemedy(ctx, `keep "${key}" required`),
    });
  }
  return issues;
}

function compareObjectFields(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const oldProps = objectMap(before.properties);
  const newProps = objectMap(after.properties);
  const oldReq = stringSet(before.required);
  const newReq = stringSet(after.required);

  for (const [key, oldChild] of Object.entries(oldProps)) {
    issues.push(
      ...compareExistingProperty(
        key,
        oldChild,
        newProps[key],
        oldReq.has(key),
        newReq.has(key),
        after.additionalProperties === true,
        path,
        ctx,
        visited,
      ),
    );
  }
  for (const [key, newChild] of Object.entries(newProps)) {
    if (Object.hasOwn(oldProps, key)) continue;
    const issue = compareNewProperty(
      key,
      newChild,
      newReq.has(key),
      before.additionalProperties === false,
      path,
      ctx,
    );
    if (issue !== undefined) issues.push(issue);
  }
  issues.push(
    ...compareBareRequired(oldReq, newReq, oldProps, newProps, path, ctx),
  );
  issues.push(...compareAdditionalProps(before, after, path, ctx, visited));
  return issues;
}

function compareBooleanSchema(
  before: JsonSchema,
  after: JsonSchema,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (before === after) return [];
  if (
    ctx.direction === "machine-to-hub" &&
    (before === false || after === true)
  ) {
    return [];
  }
  if (
    ctx.direction === "hub-to-machine" &&
    (after === false || before === true)
  ) {
    return [];
  }
  return [
    {
      path,
      problem: "field schema changed between boolean and object shape",
      remedy:
        ctx.direction === "machine-to-hub"
          ? keepRequestRemedy(ctx, `keep accepting previous shape at ${path}`)
          : keepReplyRemedy(ctx, `keep previous shape at ${path}`),
    },
  ];
}

function compareAllOf(
  beforeAll: unknown,
  afterAll: unknown,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  if (beforeAll === undefined && afterAll === undefined) return [];
  const bothArrays =
    Array.isArray(beforeAll) &&
    Array.isArray(afterAll) &&
    beforeAll.length === afterAll.length;
  if (!bothArrays) {
    return [
      {
        path,
        problem: "combined allOf constraints changed",
        remedy:
          ctx.direction === "machine-to-hub"
            ? keepRequestRemedy(
                ctx,
                `keep allOf constraints compatible at ${path}`,
              )
            : keepReplyRemedy(
                ctx,
                `keep allOf constraints unchanged at ${path}`,
              ),
      },
    ];
  }
  const issues: SchemaIssue[] = [];
  for (let idx = 0; idx < beforeAll.length; idx++) {
    issues.push(
      ...compareNode(
        beforeAll[idx] as JsonSchema,
        afterAll[idx] as JsonSchema,
        `${path}.allOf[${idx}]`,
        ctx,
        visited,
      ),
    );
  }
  return issues;
}

function enterRefPair(
  beforeRef: string | undefined,
  afterRef: string | undefined,
  visited: Set<string>,
): Set<string> | undefined {
  if (beforeRef === undefined || afterRef === undefined) return visited;
  const pair = `${beforeRef}|${afterRef}`;
  if (visited.has(pair)) return undefined;
  const next = new Set(visited);
  next.add(pair);
  return next;
}

function compareItems(
  beforeItems: unknown,
  afterItems: unknown,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  if (beforeItems === undefined && afterItems === undefined) return [];
  return compareNode(
    (beforeItems ?? true) as JsonSchema,
    (afterItems ?? true) as JsonSchema,
    `${path}[]`,
    ctx,
    visited,
  );
}

const UNION_ONLY_KEYS = new Set([
  "oneOf",
  "anyOf",
  "$schema",
  "$id",
  "$defs",
  "title",
  "description",
  "$comment",
  "default",
  "examples",
]);

function hasSiblingKeywords(node: SchemaObject): boolean {
  return Object.keys(node).some((key) => !UNION_ONLY_KEYS.has(key));
}

function compareNonUnionKeywords(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  return [
    ...compareUnknownKeywords(before, after, path, ctx),
    ...compareTypesAndEnums(before, after, path, ctx),
    ...compareConstraints(before, after, path, ctx),
    ...compareObjectFields(before, after, path, ctx, visited),
    ...compareItems(before.items, after.items, path, ctx, visited),
    ...compareAllOf(before.allOf, after.allOf, path, ctx, visited),
  ];
}

function compareObjectNode(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const bUnion = unionBranches(before);
  const aUnion = unionBranches(after);
  if (bUnion === undefined && aUnion === undefined) {
    return compareNonUnionKeywords(before, after, path, ctx, visited);
  }
  if (bUnion !== undefined && aUnion !== undefined) {
    return [
      ...compareNonUnionKeywords(before, after, path, ctx, visited),
      ...compareUnions(bUnion, aUnion, path, ctx, visited),
    ];
  }
  const unionNode = bUnion !== undefined ? before : after;
  if (!hasSiblingKeywords(unionNode)) {
    return compareUnions(
      bUnion ?? [before],
      aUnion ?? [after],
      path,
      ctx,
      visited,
    );
  }
  return [
    ...compareNonUnionKeywords(before, after, path, ctx, visited),
    ...compareUnions(bUnion ?? [{}], aUnion ?? [{}], path, ctx, visited),
  ];
}

function compareNode(
  rawBefore: JsonSchema,
  rawAfter: JsonSchema,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const bRes = resolveSchema(rawBefore, ctx.beforeDefs);
  const aRes = resolveSchema(rawAfter, ctx.afterDefs);
  const nextVisited = enterRefPair(bRes.ref, aRes.ref, visited);
  if (nextVisited === undefined) return [];
  if (typeof bRes.schema === "boolean" || typeof aRes.schema === "boolean") {
    return compareBooleanSchema(bRes.schema, aRes.schema, path, ctx);
  }
  return compareObjectNode(bRes.schema, aRes.schema, path, ctx, nextVisited);
}

export function compareSchemas(
  before: JsonSchema,
  after: JsonSchema,
  ctx: CompareContext,
): SchemaIssue[] {
  return compareNode(before, after, "$", ctx, new Set());
}
