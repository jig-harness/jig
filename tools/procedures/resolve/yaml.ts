/**
 * Strict, bounded YAML parsing for procedures, catalogs, studies and discovery
 * blocks. Uses the vendored `js-yaml` parser (which rejects duplicate mapping
 * keys) and enforces byte, depth, node-count, alias-free and JSON-value limits
 * before any schema code sees the result.
 */
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { load } from "../../../plugin/shared/yaml.ts";
import { type ResolveOutcome, resolveFailed } from "./types.ts";

/** Maximum YAML document size accepted by the resolver (256 KiB). */
export const MAX_YAML_BYTES = 256 * 1024;
const MAX_YAML_DEPTH = 32;
const MAX_YAML_NODES = 10_000;
const MAX_ALIAS_TOKENS = 16;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface StackEntry {
  value: unknown;
  depth: number;
  path: string;
}

function invalidAt(
  location: string,
  path: string,
  reason: string,
): ResolveOutcome<never> {
  return resolveFailed("invalid-yaml", `${location} ${reason}`, {
    field: path || undefined,
    location,
  });
}

function pushArray(
  list: unknown[],
  depth: number,
  path: string,
  seen: Set<object>,
  stack: StackEntry[],
  location: string,
): ResolveOutcome<true> {
  if (seen.has(list)) {
    return invalidAt(location, path, "uses YAML aliases, which are forbidden");
  }
  seen.add(list);
  for (let i = list.length - 1; i >= 0; i--) {
    stack.push({ value: list[i], depth: depth + 1, path: `${path}[${i}]` });
  }
  return ok(true);
}

function pushMapping(
  map: Record<string, unknown>,
  depth: number,
  path: string,
  seen: Set<object>,
  stack: StackEntry[],
  location: string,
): ResolveOutcome<true> {
  if (seen.has(map)) {
    return invalidAt(location, path, "uses YAML aliases, which are forbidden");
  }
  seen.add(map);
  const keys = Object.keys(map);
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i] ?? "";
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key)) {
      return resolveFailed(
        "unknown-key",
        `${location} contains forbidden key ${JSON.stringify(key)}`,
        { field: nextPath, location },
      );
    }
    stack.push({ value: map[key], depth: depth + 1, path: nextPath });
  }
  return ok(true);
}

function visitNode(
  entry: StackEntry,
  seen: Set<object>,
  stack: StackEntry[],
  location: string,
): ResolveOutcome<true> {
  const { value, depth, path } = entry;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return ok(true);
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? ok(true)
      : invalidAt(location, path, "contains a non-finite number");
  }
  if (value === undefined) {
    return invalidAt(location, path, "contains an undefined value");
  }
  if (Array.isArray(value)) {
    return pushArray(value, depth, path, seen, stack, location);
  }
  if (isMapping(value)) {
    return pushMapping(value, depth, path, seen, stack, location);
  }
  return invalidAt(
    location,
    path,
    "contains a non-JSON YAML value (quote dates and special scalars)",
  );
}

function validateTree(
  root: unknown,
  location: string,
): ResolveOutcome<unknown> {
  const seen = new Set<object>();
  const stack: StackEntry[] = [{ value: root, depth: 0, path: "" }];
  let nodes = 0;

  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    nodes += 1;
    if (nodes > MAX_YAML_NODES) {
      return invalidAt(
        location,
        entry.path,
        `exceeds the maximum node limit of ${MAX_YAML_NODES}`,
      );
    }
    if (entry.depth > MAX_YAML_DEPTH) {
      return invalidAt(
        location,
        entry.path,
        `nests deeper than ${MAX_YAML_DEPTH} levels`,
      );
    }
    const step = visitNode(entry, seen, stack, location);
    if (!step.ok) return step;
  }
  return ok(root);
}

/** Parse YAML strictly, enforcing size, depth, node, alias and duplicate-key rules. */
export function parseStrictYaml(
  text: string,
  location: string,
): ResolveOutcome<unknown> {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_YAML_BYTES) {
    return resolveFailed(
      "invalid-yaml",
      `${location} is ${bytes} bytes, exceeding the ${MAX_YAML_BYTES}-byte limit`,
      { location },
    );
  }
  const aliasMatches = text.match(/(?:^|[\s,[\]{:])\*[A-Za-z0-9_-]+/gm);
  if (aliasMatches !== null && aliasMatches.length > MAX_ALIAS_TOKENS) {
    return resolveFailed(
      "invalid-yaml",
      `${location} contains too many YAML alias references`,
      { location },
    );
  }

  let parsed: unknown;
  try {
    parsed = load(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/duplicated mapping key/i.test(message)) {
      return resolveFailed(
        "duplicate-key",
        `${location}: duplicate mapping key (${message})`,
        { location, cause: error },
      );
    }
    return resolveFailed(
      "invalid-yaml",
      `${location} is not valid YAML: ${message}`,
      { location, cause: error },
    );
  }

  return validateTree(parsed, location);
}
