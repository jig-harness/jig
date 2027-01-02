// Scope: direction-aware comparison of JSON Schema scalar types, enums/consts,
// numeric/string/array/object bounds, patterns, uniqueItems, and unknown keywords.
import {
  type CompareContext,
  checkValueDeclared,
  keepReplyRemedy,
  keepRequestRemedy,
  type SchemaIssue,
} from "./compare-gates.ts";

export type SchemaObject = Readonly<Record<string, unknown>>;

const ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "$defs",
  "title",
  "description",
  "$comment",
  "default",
  "examples",
]);

const HANDLED = new Set([
  "$ref",
  "type",
  "const",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "items",
  "anyOf",
  "oneOf",
  "allOf",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "x-jig-min-utf16",
  "x-jig-max-utf16",
  "pattern",
  "uniqueItems",
]);

const LOWER_BOUNDS = [
  "minimum",
  "minLength",
  "minItems",
  "minProperties",
  "x-jig-min-utf16",
] as const;
const UPPER_BOUNDS = [
  "maximum",
  "maxLength",
  "maxItems",
  "maxProperties",
  "x-jig-max-utf16",
] as const;

const same = (a: unknown, b: unknown): boolean => Bun.deepEquals(a, b, true);

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function schemaTypes(node: SchemaObject): Set<string> | undefined {
  if (typeof node.type === "string") return new Set([node.type]);
  if (Array.isArray(node.type)) {
    return new Set(node.type.filter((t): t is string => typeof t === "string"));
  }
  if (Object.hasOwn(node, "const")) return new Set([valueType(node.const)]);
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return new Set(node.enum.map(valueType));
  }
  return undefined;
}

function typeAcceptedBy(given: string, accepted: ReadonlySet<string>): boolean {
  return accepted.has(given) || (given === "integer" && accepted.has("number"));
}

function enumValuesOf(node: SchemaObject): readonly unknown[] | undefined {
  if (Object.hasOwn(node, "const")) return [node.const];
  return Array.isArray(node.enum) ? node.enum : undefined;
}

function compareRequestTypes(
  beforeTypes: Set<string> | undefined,
  afterTypes: Set<string> | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (afterTypes === undefined) return [];
  if (beforeTypes === undefined) {
    return [
      {
        path,
        problem: `request field type was narrowed to ${[...afterTypes].join("|")}`,
        remedy: keepRequestRemedy(
          ctx,
          `keep accepting previous types at ${path}`,
        ),
      },
    ];
  }
  const issues: SchemaIssue[] = [];
  for (const t of beforeTypes) {
    if (!typeAcceptedBy(t, afterTypes)) {
      issues.push({
        path,
        problem: `request field no longer accepts type "${t}" (now ${[...afterTypes].join("|")})`,
        remedy: keepRequestRemedy(ctx, `keep accepting type "${t}" at ${path}`),
      });
    }
  }
  return issues;
}

function compareReplyTypes(
  beforeTypes: Set<string> | undefined,
  afterTypes: Set<string> | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (beforeTypes === undefined) return [];
  if (afterTypes === undefined) {
    return [
      {
        path,
        problem: `hub answer field type became unrestricted (was ${[...beforeTypes].join("|")})`,
        remedy: keepReplyRemedy(
          ctx,
          `keep type ${[...beforeTypes].join("|")} at ${path}`,
        ),
      },
    ];
  }
  const issues: SchemaIssue[] = [];
  for (const t of afterTypes) {
    if (typeAcceptedBy(t, beforeTypes)) continue;
    if (t === "null") {
      const issue = checkValueDeclared(
        ctx,
        path,
        null,
        `hub answer field type changed to include "null" (was ${[...beforeTypes].join("|")})`,
      );
      if (issue !== undefined) issues.push(issue);
      continue;
    }
    issues.push({
      path,
      problem: `hub answer field type changed to include "${t}" (was ${[...beforeTypes].join("|")})`,
      remedy: keepReplyRemedy(
        ctx,
        `keep type ${[...beforeTypes].join("|")} at ${path}`,
      ),
    });
  }
  return issues;
}

function compareRequestEnums(
  beforeEnum: readonly unknown[] | undefined,
  afterEnum: readonly unknown[] | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (afterEnum === undefined) return [];
  if (beforeEnum === undefined) {
    return [
      {
        path,
        problem: `request field narrowed to closed values [${afterEnum.map((v) => JSON.stringify(v)).join(", ")}]`,
        remedy: keepRequestRemedy(
          ctx,
          `keep accepting previous values at ${path}`,
        ),
      },
    ];
  }
  const issues: SchemaIssue[] = [];
  for (const oldVal of beforeEnum) {
    if (!afterEnum.some((v) => same(v, oldVal))) {
      issues.push({
        path,
        problem: `request field no longer accepts value ${JSON.stringify(oldVal)}`,
        remedy: keepRequestRemedy(
          ctx,
          `keep accepting ${JSON.stringify(oldVal)} at ${path}`,
        ),
      });
    }
  }
  return issues;
}

function compareReplyEnums(
  beforeEnum: readonly unknown[] | undefined,
  afterEnum: readonly unknown[] | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  if (beforeEnum === undefined) return [];
  if (afterEnum === undefined) {
    return [
      {
        path,
        problem:
          "hub answer field dropped its closed value list and may send unknown values",
        remedy: keepReplyRemedy(ctx, `keep the closed value list at ${path}`),
      },
    ];
  }
  const issues: SchemaIssue[] = [];
  for (const newVal of afterEnum) {
    if (beforeEnum.some((v) => same(v, newVal))) continue;
    const issue = checkValueDeclared(
      ctx,
      path,
      newVal,
      `undeclared new value ${JSON.stringify(newVal)} added to hub answer`,
    );
    if (issue !== undefined) issues.push(issue);
  }
  return issues;
}

export function compareTypesAndEnums(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  const beforeTypes = schemaTypes(before);
  const afterTypes = schemaTypes(after);
  const beforeEnum = enumValuesOf(before);
  const afterEnum = enumValuesOf(after);
  if (ctx.direction === "machine-to-hub") {
    return [
      ...compareRequestTypes(beforeTypes, afterTypes, path, ctx),
      ...compareRequestEnums(beforeEnum, afterEnum, path, ctx),
    ];
  }
  return [
    ...compareReplyTypes(beforeTypes, afterTypes, path, ctx),
    ...compareReplyEnums(beforeEnum, afterEnum, path, ctx),
  ];
}

function numOf(node: SchemaObject, key: string): number | undefined {
  return typeof node[key] === "number" ? (node[key] as number) : undefined;
}

function compareRequestLowerBound(
  key: (typeof LOWER_BOUNDS)[number],
  was: number | undefined,
  now: number | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (now === undefined) return undefined;
  const tightened =
    was === undefined ? key === "minimum" || now > 0 : now > was;
  if (!tightened) return undefined;
  return {
    path,
    problem: `request ${key} narrowed from ${was ?? "unbounded"} to ${now}`,
    remedy: keepRequestRemedy(
      ctx,
      `keep ${key} <= ${was ?? "unbounded"} at ${path}`,
    ),
  };
}

function compareReplyLowerBound(
  key: (typeof LOWER_BOUNDS)[number],
  was: number | undefined,
  now: number | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (was === undefined) return undefined;
  const relaxed = now === undefined ? key === "minimum" || was > 0 : now < was;
  if (!relaxed) return undefined;
  return {
    path,
    problem: `hub answer ${key} widened from ${was} to ${now ?? "unbounded"}`,
    remedy: keepReplyRemedy(ctx, `keep ${key} >= ${was} at ${path}`),
  };
}

function compareLowerBound(
  key: (typeof LOWER_BOUNDS)[number],
  was: number | undefined,
  now: number | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  return ctx.direction === "machine-to-hub"
    ? compareRequestLowerBound(key, was, now, path, ctx)
    : compareReplyLowerBound(key, was, now, path, ctx);
}

function compareRequestUpperBound(
  key: (typeof UPPER_BOUNDS)[number],
  was: number | undefined,
  now: number | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (now === undefined || (was !== undefined && now >= was)) return undefined;
  return {
    path,
    problem: `request ${key} narrowed from ${was ?? "unbounded"} to ${now}`,
    remedy: keepRequestRemedy(
      ctx,
      `keep ${key} >= ${was ?? "unbounded"} at ${path}`,
    ),
  };
}

function compareReplyUpperBound(
  key: (typeof UPPER_BOUNDS)[number],
  was: number | undefined,
  now: number | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  if (was === undefined || (now !== undefined && now <= was)) return undefined;
  return {
    path,
    problem: `hub answer ${key} widened from ${was} to ${now ?? "unbounded"}`,
    remedy: keepReplyRemedy(ctx, `keep ${key} <= ${was} at ${path}`),
  };
}

function compareUpperBound(
  key: (typeof UPPER_BOUNDS)[number],
  was: number | undefined,
  now: number | undefined,
  path: string,
  ctx: CompareContext,
): SchemaIssue | undefined {
  return ctx.direction === "machine-to-hub"
    ? compareRequestUpperBound(key, was, now, path, ctx)
    : compareReplyUpperBound(key, was, now, path, ctx);
}

function compareRequestPatternAndUnique(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (after.pattern !== undefined && after.pattern !== before.pattern) {
    issues.push({
      path,
      problem: "request pattern changed or was added",
      remedy: keepRequestRemedy(ctx, `keep previous pattern at ${path}`),
    });
  }
  if (before.uniqueItems !== true && after.uniqueItems === true) {
    issues.push({
      path,
      problem: "request now requires uniqueItems",
      remedy: keepRequestRemedy(ctx, `do not require uniqueItems at ${path}`),
    });
  }
  return issues;
}

function compareReplyPatternAndUnique(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (before.pattern !== undefined && after.pattern !== before.pattern) {
    issues.push({
      path,
      problem: "hub answer pattern changed or was removed",
      remedy: keepReplyRemedy(
        ctx,
        `keep pattern ${JSON.stringify(before.pattern)} at ${path}`,
      ),
    });
  }
  if (before.uniqueItems === true && after.uniqueItems !== true) {
    issues.push({
      path,
      problem: "hub answer dropped uniqueItems",
      remedy: keepReplyRemedy(ctx, `keep uniqueItems: true at ${path}`),
    });
  }
  return issues;
}

function comparePatternAndUnique(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  return ctx.direction === "machine-to-hub"
    ? compareRequestPatternAndUnique(before, after, path, ctx)
    : compareReplyPatternAndUnique(before, after, path, ctx);
}

export function compareConstraints(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  for (const key of LOWER_BOUNDS) {
    const issue = compareLowerBound(
      key,
      numOf(before, key),
      numOf(after, key),
      path,
      ctx,
    );
    if (issue !== undefined) issues.push(issue);
  }
  for (const key of UPPER_BOUNDS) {
    const issue = compareUpperBound(
      key,
      numOf(before, key),
      numOf(after, key),
      path,
      ctx,
    );
    if (issue !== undefined) issues.push(issue);
  }
  issues.push(...comparePatternAndUnique(before, after, path, ctx));
  return issues;
}

export function compareUnknownKeywords(
  before: SchemaObject,
  after: SchemaObject,
  path: string,
  ctx: CompareContext,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (ANNOTATIONS.has(key) || HANDLED.has(key)) continue;
    if (!same(before[key], after[key])) {
      issues.push({
        path,
        problem: `schema keyword "${key}" changed`,
        remedy:
          ctx.direction === "machine-to-hub"
            ? keepRequestRemedy(ctx, `keep "${key}" compatible at ${path}`)
            : keepReplyRemedy(ctx, `keep "${key}" unchanged at ${path}`),
      });
    }
  }
  return issues;
}
