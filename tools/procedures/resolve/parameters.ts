/**
 * Typed parameter binding (`with`) and explicitly overridable leaf application
 * (`overrides`) with full post-override revalidation.
 */
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { validateRepoPathPattern } from "./paths.ts";
import { parseDurationMs, validateProcedureDefinition } from "./schema.ts";
import type {
  ParameterSpec,
  ProcedureDefinition,
  ResolveOutcome,
} from "./types.ts";
import { resolveFailed } from "./types.ts";

const MAX_PARAM_LIST_ITEMS = 200;

function validatePathsValue(
  value: unknown,
  spec: Extract<ParameterSpec, { type: "paths" }>,
  field: string,
  location: string,
): ResolveOutcome<readonly string[]> {
  if (!Array.isArray(value)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a list of path patterns`,
      { field, location },
    );
  }
  const min = spec.min_items ?? 1;
  const max = spec.max_items ?? MAX_PARAM_LIST_ITEMS;
  if (value.length < min || value.length > max) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must have between ${min} and ${max} path patterns`,
      { field, location },
    );
  }
  const patterns: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const pat = validateRepoPathPattern(value[i], `${field}[${i}]`, location);
    if (!pat.ok) return pat;
    patterns.push(pat.value);
  }
  return ok(patterns);
}

function validateStringValue(
  value: unknown,
  spec: Extract<ParameterSpec, { type: "string" }>,
  field: string,
  location: string,
): ResolveOutcome<string> {
  if (typeof value !== "string" || /[\p{Cc}]/u.test(value)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a string without control characters`,
      { field, location },
    );
  }
  if (spec.min_length !== undefined && value.length < spec.min_length) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} is shorter than ${spec.min_length} characters`,
      { field, location },
    );
  }
  if (spec.max_length !== undefined && value.length > spec.max_length) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} exceeds ${spec.max_length} characters`,
      { field, location },
    );
  }
  if (spec.enum !== undefined && !spec.enum.includes(value)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be one of ${spec.enum.join(", ")}`,
      { field, location },
    );
  }
  return ok(value);
}

function validateNumericValue(
  value: unknown,
  spec: Extract<ParameterSpec, { type: "integer" | "number" }>,
  field: string,
  location: string,
): ResolveOutcome<number> {
  const valid =
    typeof value === "number" &&
    Number.isFinite(value) &&
    (spec.type === "number" || Number.isSafeInteger(value));
  if (!valid) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a ${spec.type}`,
      {
        field,
        location,
      },
    );
  }
  if (spec.min !== undefined && value < spec.min) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be at least ${spec.min}`,
      { field, location },
    );
  }
  if (spec.max !== undefined && value > spec.max) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be at most ${spec.max}`,
      { field, location },
    );
  }
  return ok(value);
}

function validateDurationValue(
  value: unknown,
  spec: Extract<ParameterSpec, { type: "duration" }>,
  field: string,
  location: string,
): ResolveOutcome<string> {
  const ms = parseDurationMs(value, field, location);
  if (!ms.ok) return ms;
  const min =
    spec.min === undefined
      ? ok(undefined)
      : parseDurationMs(spec.min, `${field}.min`, location);
  if (!min.ok) return min;
  const max =
    spec.max === undefined
      ? ok(undefined)
      : parseDurationMs(spec.max, `${field}.max`, location);
  if (!max.ok) return max;
  if (min.value !== undefined && ms.value < min.value) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be at least ${spec.min}`,
      { field, location },
    );
  }
  if (max.value !== undefined && ms.value > max.value) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be at most ${spec.max}`,
      { field, location },
    );
  }
  return ok((value as string).trim());
}

function validateParamValue(
  value: unknown,
  spec: ParameterSpec,
  field: string,
  location: string,
): ResolveOutcome<unknown> {
  if (value === null || value === undefined) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} cannot be null`,
      {
        field,
        location,
      },
    );
  }
  switch (spec.type) {
    case "paths":
      return validatePathsValue(value, spec, field, location);
    case "string":
      return validateStringValue(value, spec, field, location);
    case "integer":
    case "number":
      return validateNumericValue(value, spec, field, location);
    case "boolean":
      return typeof value === "boolean"
        ? ok(value)
        : resolveFailed(
            "invalid-type",
            `${field} in ${location} must be a boolean`,
            {
              field,
              location,
            },
          );
    case "duration":
      return validateDurationValue(value, spec, field, location);
  }
}

/** Bind consumer `with` inputs to declared typed parameters, returning pure structured data. */
export function bindParameters(
  specs: Readonly<Record<string, ParameterSpec>>,
  supplied: Readonly<Record<string, unknown>>,
  location: string,
): ResolveOutcome<Readonly<Record<string, unknown>>> {
  for (const key of Object.keys(supplied)) {
    if (!Object.hasOwn(specs, key)) {
      return resolveFailed(
        "unknown-key",
        `with.${key} in ${location} is not a declared parameter`,
        { field: `with.${key}`, location },
      );
    }
  }
  const bound: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const field = `with.${name}`;
    if (Object.hasOwn(supplied, name)) {
      const checked = validateParamValue(supplied[name], spec, field, location);
      if (!checked.ok) return checked;
      bound[name] = checked.value;
    } else if (spec.default !== undefined) {
      const checkedDefault = validateParamValue(
        structuredClone(spec.default),
        spec,
        field,
        location,
      );
      if (!checkedDefault.ok) return checkedDefault;
      bound[name] = checkedDefault.value;
    } else if (spec.required) {
      return resolveFailed(
        "invalid-type",
        `${field} in ${location} is required`,
        {
          field,
          location,
        },
      );
    }
  }
  return ok(bound);
}

function collectOverrideEntry(
  key: string,
  value: unknown,
  location: string,
  prefix: string,
  seen: Set<string>,
): ResolveOutcome<readonly { path: string; value: unknown }[]> {
  const path = prefix ? `${prefix}.${key}` : key;
  if (key.includes(".")) {
    return resolveFailed(
      "undeclared-override",
      `overrides.${path} in ${location} must use nested mappings rather than dotted keys`,
      { field: `overrides.${path}`, location },
    );
  }
  if (value === null || value === undefined) {
    return resolveFailed(
      "undeclared-override",
      `overrides.${path} in ${location} cannot be null (removing constraints is forbidden)`,
      { field: `overrides.${path}`, location },
    );
  }
  if (isMapping(value)) {
    if (Object.keys(value).length === 0) {
      return resolveFailed(
        "undeclared-override",
        `overrides.${path} in ${location} must name a concrete leaf override`,
        { field: `overrides.${path}`, location },
      );
    }
    return collectOverrideLeaves(value, location, path, seen);
  }
  if (seen.has(path)) {
    return resolveFailed(
      "duplicate-key",
      `overrides.${path} in ${location} is specified more than once`,
      { field: `overrides.${path}`, location },
    );
  }
  seen.add(path);
  return ok([{ path, value }]);
}

function collectOverrideLeaves(
  overrides: Readonly<Record<string, unknown>>,
  location: string,
  prefix = "",
  seen: Set<string> = new Set(),
): ResolveOutcome<readonly { path: string; value: unknown }[]> {
  const leaves: { path: string; value: unknown }[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    const entry = collectOverrideEntry(key, value, location, prefix, seen);
    if (!entry.ok) return entry;
    leaves.push(...entry.value);
  }
  return ok(leaves);
}

function setNestedLeaf(
  target: Record<string, unknown>,
  dottedPath: string,
  value: unknown,
): void {
  const parts = dottedPath.split(".");
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i] ?? "";
    const existing = cursor[key];
    if (isMapping(existing)) {
      cursor = existing;
    } else {
      const next: Record<string, unknown> = {};
      cursor[key] = next;
      cursor = next;
    }
  }
  cursor[parts[parts.length - 1] ?? ""] = structuredClone(value);
}

/** Apply explicitly overridable leaves and revalidate the complete resulting definition. */
export function applyOverrides(
  definition: ProcedureDefinition,
  rawDefinition: Record<string, unknown>,
  overrides: Readonly<Record<string, unknown>>,
  location: string,
  options: {
    allowedReaders?: readonly string[] | undefined;
    sanitizePolicy?: SanitizePolicy | undefined;
  } = {},
): ResolveOutcome<ProcedureDefinition> {
  if (Object.keys(overrides).length === 0) return ok(definition);
  const leaves = collectOverrideLeaves(overrides, location);
  if (!leaves.ok) return leaves;

  const allowed = new Set<string>(definition.overridable);
  const patched = structuredClone(rawDefinition);
  for (const { path, value } of leaves.value) {
    if (!allowed.has(path)) {
      return resolveFailed(
        "undeclared-override",
        `overrides.${path} in ${location} is not declared in overridable`,
        { field: `overrides.${path}`, location },
      );
    }
    if (path === "selection.paths" && "paths_from" in definition.selection) {
      return resolveFailed(
        "undeclared-override",
        `overrides.selection.paths in ${location} cannot override a selection bound by paths_from`,
        { field: "overrides.selection.paths", location },
      );
    }
    setNestedLeaf(patched, path, value);
  }

  return validateProcedureDefinition(patched, location, {
    allowedReaders: options.allowedReaders,
    expectedName: definition.name,
    forbidCatalogFields: true,
    sanitizePolicy: options.sanitizePolicy,
  });
}
