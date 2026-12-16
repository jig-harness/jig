/**
 * Shared low-level validators for procedure schema fields: duration strings,
 * closed-object key checks, unique allowlisted string lists, and typed
 * parameter specifications.
 */
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { validateRepoPathPattern } from "./paths.ts";
import {
  type ParameterSpec,
  type ResolveOutcome,
  resolveFailed,
} from "./types.ts";

const DURATION_PATTERN = /^([1-9]\d*)(ms|s|m|h)$/;
const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const MAX_DURATION_MS = 24 * 3_600_000;

const AUTHORITY_ATTEMPT_KEYS = new Set([
  "grants",
  "grant",
  "permissions",
  "destinations",
  "destination",
  "credentials",
  "credential",
  "secrets",
  "network",
  "allow_network",
  "hooks",
  "env",
  "account",
  "accounts",
]);

const NESTED_SOURCE_KEYS = new Set(["uses", "catalogs", "catalog", "extends"]);

/** Parse a bounded positive duration string (e.g. `5m`, `30s`) into milliseconds. */
export function parseDurationMs(
  value: unknown,
  field: string,
  location: string,
): ResolveOutcome<number> {
  if (typeof value !== "string") {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a duration string (such as "5m" or "30s")`,
      { field, location },
    );
  }
  const match = DURATION_PATTERN.exec(value.trim());
  if (match === null) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} is not a valid positive duration (${JSON.stringify(value)})`,
      { field, location },
    );
  }
  const ms = Number(match[1]) * (DURATION_UNITS[match[2] ?? ""] ?? 0);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_DURATION_MS) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} is out of bounds (${JSON.stringify(value)})`,
      { field, location },
    );
  }
  return ok(ms);
}

/** Reject unknown, nested-source or authority-granting keys on a closed object. */
export function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  location: string,
  forbidNested = false,
): ResolveOutcome<true> {
  for (const key of Object.keys(obj)) {
    if (allowed.has(key)) continue;
    const field = prefix ? `${prefix}.${key}` : key;
    const lower = key.toLowerCase();
    if (forbidNested && NESTED_SOURCE_KEYS.has(lower)) {
      return resolveFailed(
        "nested-source",
        `${field} in ${location} cannot nest another procedure source`,
        { field, location },
      );
    }
    if (AUTHORITY_ATTEMPT_KEYS.has(lower)) {
      return resolveFailed(
        "unauthorized",
        `${field} in ${location} cannot grant access, credentials or destinations`,
        { field, location },
      );
    }
    return resolveFailed(
      "unknown-key",
      `${field} in ${location} is not a recognized field`,
      { field, location },
    );
  }
  return ok(true);
}

/** Validate a non-empty list of unique strings against a closed allowlist. */
export function uniqueStringList<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  field: string,
  location: string,
  unauthorizedOnUnknown: boolean,
): ResolveOutcome<readonly T[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a non-empty list`,
      { field, location },
    );
  }
  const allowedSet = new Set<string>(allowed);
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const itemField = `${field}[${i}]`;
    if (typeof item !== "string" || item.length === 0) {
      return resolveFailed(
        "invalid-type",
        `${itemField} in ${location} must be a non-empty string`,
        { field: itemField, location },
      );
    }
    if (!allowedSet.has(item)) {
      return resolveFailed(
        unauthorizedOnUnknown ? "unauthorized" : "invalid-type",
        `${itemField} in ${location} is not permitted (${JSON.stringify(item)})`,
        { field: itemField, location },
      );
    }
    if (seen.has(item)) {
      return resolveFailed(
        "duplicate-key",
        `${itemField} in ${location} repeats ${JSON.stringify(item)}`,
        { field: itemField, location },
      );
    }
    seen.add(item);
    out.push(item as T);
  }
  return ok(out);
}

function optionalIntBound(
  raw: unknown,
  minAllowed: number,
  field: string,
  location: string,
): ResolveOutcome<number | undefined> {
  if (raw === undefined) return ok(undefined);
  if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    raw < minAllowed
  ) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be an integer >= ${minAllowed}`,
      { field, location },
    );
  }
  return ok(raw);
}

function checkMinMaxOrder(
  min: number | undefined,
  max: number | undefined,
  field: string,
  location: string,
): ResolveOutcome<true> {
  if (min !== undefined && max !== undefined && min > max) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} has min > max`,
      { field, location },
    );
  }
  return ok(true);
}

function parseDefaultPaths(
  raw: unknown,
  minItems: number | undefined,
  maxItems: number | undefined,
  field: string,
  location: string,
): ResolveOutcome<string[] | undefined> {
  if (raw === undefined) return ok(undefined);
  if (!Array.isArray(raw)) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} must be a list of path patterns`,
      { field: `${field}.default`, location },
    );
  }
  const min = minItems ?? 1;
  if (raw.length < min || (maxItems !== undefined && raw.length > maxItems)) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} violates min_items/max_items bounds`,
      { field: `${field}.default`, location },
    );
  }
  const defVal: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const pat = validateRepoPathPattern(
      raw[i],
      `${field}.default[${i}]`,
      location,
    );
    if (!pat.ok) return pat;
    defVal.push(pat.value);
  }
  return ok(defVal);
}

function parsePathsSpec(
  raw: Record<string, unknown>,
  required: boolean | undefined,
  field: string,
  location: string,
): ResolveOutcome<ParameterSpec> {
  const keys = checkAllowedKeys(
    raw,
    new Set(["type", "required", "default", "min_items", "max_items"]),
    field,
    location,
  );
  if (!keys.ok) return keys;
  const minItems = optionalIntBound(
    raw.min_items,
    0,
    `${field}.min_items`,
    location,
  );
  if (!minItems.ok) return minItems;
  const maxItems = optionalIntBound(
    raw.max_items,
    1,
    `${field}.max_items`,
    location,
  );
  if (!maxItems.ok) return maxItems;
  const order = checkMinMaxOrder(
    minItems.value,
    maxItems.value,
    field,
    location,
  );
  if (!order.ok) return order;
  const defVal = parseDefaultPaths(
    raw.default,
    minItems.value,
    maxItems.value,
    field,
    location,
  );
  if (!defVal.ok) return defVal;
  return ok({
    type: "paths",
    ...(required === undefined ? {} : { required }),
    ...(defVal.value === undefined ? {} : { default: defVal.value }),
    ...(minItems.value === undefined ? {} : { min_items: minItems.value }),
    ...(maxItems.value === undefined ? {} : { max_items: maxItems.value }),
  });
}

function parseStringEnum(
  raw: unknown,
  field: string,
  location: string,
): ResolveOutcome<readonly string[] | undefined> {
  if (raw === undefined) return ok(undefined);
  if (!Array.isArray(raw) || raw.length === 0) {
    return resolveFailed(
      "invalid-type",
      `${field}.enum in ${location} must be a non-empty list of strings`,
      { field: `${field}.enum`, location },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || /[\p{Cc}]/u.test(item)) {
      return resolveFailed(
        "invalid-type",
        `${field}.enum[${i}] in ${location} must be a string without control characters`,
        { field: `${field}.enum[${i}]`, location },
      );
    }
    if (seen.has(item)) {
      return resolveFailed(
        "duplicate-key",
        `${field}.enum[${i}] in ${location} repeats ${JSON.stringify(item)}`,
        { field: `${field}.enum[${i}]`, location },
      );
    }
    seen.add(item);
    out.push(item);
  }
  return ok(out);
}

function checkStringDefault(
  rawDefault: unknown,
  minLen: number | undefined,
  maxLen: number | undefined,
  allowedEnum: readonly string[] | undefined,
  field: string,
  location: string,
): ResolveOutcome<string | undefined> {
  if (rawDefault === undefined) return ok(undefined);
  if (typeof rawDefault !== "string" || /[\p{Cc}]/u.test(rawDefault)) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} must be a string without control characters`,
      { field: `${field}.default`, location },
    );
  }
  if (
    (minLen !== undefined && rawDefault.length < minLen) ||
    (maxLen !== undefined && rawDefault.length > maxLen)
  ) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} falls outside length bounds`,
      { field: `${field}.default`, location },
    );
  }
  if (allowedEnum !== undefined && !allowedEnum.includes(rawDefault)) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} must be one of ${allowedEnum.join(", ")}`,
      { field: `${field}.default`, location },
    );
  }
  return ok(rawDefault);
}

function parseStringSpec(
  raw: Record<string, unknown>,
  required: boolean | undefined,
  field: string,
  location: string,
): ResolveOutcome<ParameterSpec> {
  const keys = checkAllowedKeys(
    raw,
    new Set([
      "type",
      "required",
      "default",
      "min_length",
      "max_length",
      "enum",
    ]),
    field,
    location,
  );
  if (!keys.ok) return keys;
  const parsedEnum = parseStringEnum(raw.enum, field, location);
  if (!parsedEnum.ok) return parsedEnum;
  const minLen = optionalIntBound(
    raw.min_length,
    0,
    `${field}.min_length`,
    location,
  );
  if (!minLen.ok) return minLen;
  const maxLen = optionalIntBound(
    raw.max_length,
    1,
    `${field}.max_length`,
    location,
  );
  if (!maxLen.ok) return maxLen;
  const order = checkMinMaxOrder(minLen.value, maxLen.value, field, location);
  if (!order.ok) return order;
  const defVal = checkStringDefault(
    raw.default,
    minLen.value,
    maxLen.value,
    parsedEnum.value,
    field,
    location,
  );
  if (!defVal.ok) return defVal;

  return ok({
    type: "string",
    ...(required === undefined ? {} : { required }),
    ...(defVal.value === undefined ? {} : { default: defVal.value }),
    ...(minLen.value === undefined ? {} : { min_length: minLen.value }),
    ...(maxLen.value === undefined ? {} : { max_length: maxLen.value }),
    ...(parsedEnum.value === undefined ? {} : { enum: parsedEnum.value }),
  });
}

function parseNumericSpec(
  type: "integer" | "number",
  raw: Record<string, unknown>,
  required: boolean | undefined,
  field: string,
  location: string,
): ResolveOutcome<ParameterSpec> {
  const keys = checkAllowedKeys(
    raw,
    new Set(["type", "required", "default", "min", "max"]),
    field,
    location,
  );
  if (!keys.ok) return keys;
  const valid = (v: unknown) =>
    typeof v === "number" &&
    Number.isFinite(v) &&
    (type === "number" || Number.isSafeInteger(v));
  for (const key of ["default", "min", "max"] as const) {
    if (raw[key] !== undefined && !valid(raw[key])) {
      return resolveFailed(
        "invalid-type",
        `${field}.${key} in ${location} must be a ${type}`,
        { field: `${field}.${key}`, location },
      );
    }
  }
  const min = raw.min as number | undefined;
  const max = raw.max as number | undefined;
  const defNum = raw.default as number | undefined;
  const order = checkMinMaxOrder(min, max, field, location);
  if (!order.ok) return order;
  if (
    defNum !== undefined &&
    ((min !== undefined && defNum < min) || (max !== undefined && defNum > max))
  ) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} falls outside [min, max]`,
      { field: `${field}.default`, location },
    );
  }
  return ok({
    type,
    ...(required === undefined ? {} : { required }),
    ...(defNum === undefined ? {} : { default: defNum }),
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
  });
}

function parseBooleanSpec(
  raw: Record<string, unknown>,
  required: boolean | undefined,
  field: string,
  location: string,
): ResolveOutcome<ParameterSpec> {
  const keys = checkAllowedKeys(
    raw,
    new Set(["type", "required", "default"]),
    field,
    location,
  );
  if (!keys.ok) return keys;
  if (raw.default !== undefined && typeof raw.default !== "boolean") {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} must be a boolean`,
      { field: `${field}.default`, location },
    );
  }
  return ok({
    type: "boolean",
    ...(required === undefined ? {} : { required }),
    ...(raw.default === undefined ? {} : { default: raw.default as boolean }),
  });
}

function checkDurationDefault(
  rawDefault: unknown,
  minMs: number | undefined,
  maxMs: number | undefined,
  field: string,
  location: string,
): ResolveOutcome<string | undefined> {
  if (rawDefault === undefined) return ok(undefined);
  const defMs = parseDurationMs(rawDefault, `${field}.default`, location);
  if (!defMs.ok) return defMs;
  const outOfRange =
    (minMs !== undefined && defMs.value < minMs) ||
    (maxMs !== undefined && defMs.value > maxMs);
  if (outOfRange) {
    return resolveFailed(
      "invalid-type",
      `${field}.default in ${location} falls outside [min, max]`,
      { field: `${field}.default`, location },
    );
  }
  return ok(rawDefault as string);
}

function parseDurationSpec(
  raw: Record<string, unknown>,
  required: boolean | undefined,
  field: string,
  location: string,
): ResolveOutcome<ParameterSpec> {
  const keys = checkAllowedKeys(
    raw,
    new Set(["type", "required", "default", "min", "max"]),
    field,
    location,
  );
  if (!keys.ok) return keys;
  const minMs =
    raw.min === undefined
      ? ok(undefined)
      : parseDurationMs(raw.min, `${field}.min`, location);
  if (!minMs.ok) return minMs;
  const maxMs =
    raw.max === undefined
      ? ok(undefined)
      : parseDurationMs(raw.max, `${field}.max`, location);
  if (!maxMs.ok) return maxMs;
  const order = checkMinMaxOrder(minMs.value, maxMs.value, field, location);
  if (!order.ok) return order;
  const defVal = checkDurationDefault(
    raw.default,
    minMs.value,
    maxMs.value,
    field,
    location,
  );
  if (!defVal.ok) return defVal;
  return ok({
    type: "duration",
    ...(required === undefined ? {} : { required }),
    ...(defVal.value === undefined ? {} : { default: defVal.value }),
    ...(raw.min === undefined ? {} : { min: raw.min as string }),
    ...(raw.max === undefined ? {} : { max: raw.max as string }),
  });
}

/** Parse one typed parameter specification inside `parameters.<name>`. */
export function parseParameterSpec(
  raw: unknown,
  name: string,
  location: string,
): ResolveOutcome<ParameterSpec> {
  const field = `parameters.${name}`;
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a mapping`,
      { field, location },
    );
  }
  if (raw.required !== undefined && typeof raw.required !== "boolean") {
    return resolveFailed(
      "invalid-type",
      `${field}.required in ${location} must be a boolean`,
      { field: `${field}.required`, location },
    );
  }
  const required = raw.required as boolean | undefined;
  switch (raw.type) {
    case "paths":
      return parsePathsSpec(raw, required, field, location);
    case "string":
      return parseStringSpec(raw, required, field, location);
    case "integer":
    case "number":
      return parseNumericSpec(raw.type, raw, required, field, location);
    case "boolean":
      return parseBooleanSpec(raw, required, field, location);
    case "duration":
      return parseDurationSpec(raw, required, field, location);
    default:
      return resolveFailed(
        "invalid-type",
        `${field}.type in ${location} is unsupported (${JSON.stringify(raw.type)})`,
        { field: `${field}.type`, location },
      );
  }
}
