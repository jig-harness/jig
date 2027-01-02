// Scope: direction-aware JSON Schema compatibility comparison for hosted-hub
// wire messages. Resolves $refs, delegates unions to `compare-union.ts`, and
// compares object, array, allOf, and boolean shapes.
import { isRecord } from "../../../lib/record.ts";
import {
  type CompareContext,
  checkFieldDeclared,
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
import {
  compareUnions,
  resolveSchema,
  type UnionInfo,
  unionInfo,
} from "./compare-union.ts";
import type { JsonSchema } from "./types.ts";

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

function objectMap(value: unknown): Record<string, JsonSchema> {
  return isRecord(value) ? (value as Record<string, JsonSchema>) : {};
}

function stringSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((v): v is string => typeof v === "string"));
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
      if (oldReq.has(key) || Object.hasOwn(newProps, key)) continue;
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

function outerContextFor(
  before: SchemaObject,
  after: SchemaObject,
  ctx: CompareContext,
): { outerRequired: Set<string>; outerIsObject: boolean } {
  const reader = ctx.direction === "machine-to-hub" ? after : before;
  return {
    outerRequired: stringSet(reader.required),
    outerIsObject: reader.type === "object",
  };
}

function compareOneSidedUnion(
  before: SchemaObject,
  after: SchemaObject,
  bInfo: UnionInfo | undefined,
  aInfo: UnionInfo | undefined,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const unionNode = bInfo !== undefined ? before : after;
  const outer = outerContextFor(before, after, ctx);
  if (!hasSiblingKeywords(unionNode)) {
    return compareUnions(
      {
        beforeBranches: bInfo?.branches ?? [before],
        afterBranches: aInfo?.branches ?? [after],
        ...(bInfo !== undefined ? { beforeKind: bInfo.kind } : {}),
        ...(aInfo !== undefined ? { afterKind: aInfo.kind } : {}),
      },
      path,
      ctx,
      visited,
      compareNode,
    );
  }
  return [
    ...compareNonUnionKeywords(before, after, path, ctx, visited),
    ...compareUnions(
      {
        beforeBranches: bInfo?.branches ?? [{}],
        afterBranches: aInfo?.branches ?? [{}],
        ...(bInfo !== undefined ? { beforeKind: bInfo.kind } : {}),
        ...(aInfo !== undefined ? { afterKind: aInfo.kind } : {}),
        ...outer,
      },
      path,
      ctx,
      visited,
      compareNode,
    ),
  ];
}

function compareObjectNode(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
  visited: Set<string>,
): SchemaIssue[] {
  const bInfo = unionInfo(before);
  const aInfo = unionInfo(after);
  if (bInfo === undefined && aInfo === undefined) {
    return compareNonUnionKeywords(before, after, path, ctx, visited);
  }
  if (bInfo !== undefined && aInfo !== undefined) {
    const outer = outerContextFor(before, after, ctx);
    return [
      ...compareNonUnionKeywords(before, after, path, ctx, visited),
      ...compareUnions(
        {
          beforeBranches: bInfo.branches,
          afterBranches: aInfo.branches,
          beforeKind: bInfo.kind,
          afterKind: aInfo.kind,
          ...outer,
        },
        path,
        ctx,
        visited,
        compareNode,
      ),
    ];
  }
  return compareOneSidedUnion(before, after, bInfo, aInfo, path, ctx, visited);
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
