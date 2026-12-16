/**
 * Strict, bounded YAML parsing for procedures, catalogs, studies and discovery
 * blocks. Rejects duplicate keys, YAML merge keys (`<<:`), anchors/aliases
 * (`&a`/`*a`), explicit YAML tags (`!!...`, `!<...>`, `!`), `%TAG` directives,
 * excess size/depth/nodes, and non-JSON scalar types at parser level before
 * any schema code runs.
 */
import { CORE_SCHEMA, load } from "../../../lib/vendor/js-yaml.mjs";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { JigError } from "../../../plugin/shared/errors.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { type ResolveOutcome, resolveFailed } from "./types.ts";

/** Maximum YAML document size accepted by the resolver (256 KiB). */
export const MAX_YAML_BYTES = 256 * 1024;
const MAX_YAML_DEPTH = 32;
const MAX_YAML_NODES = 10_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UNQUOTED_DATE = /^\d{4}-\d{2}-\d{2}(?:$|[Tt ])/;

interface StackEntry {
  value: unknown;
  depth: number;
  path: string;
}

interface ParserState {
  result: unknown;
  kind: "scalar" | "sequence" | "mapping" | null;
  tag: string | null;
  anchor: string | null;
  anchorMap: Record<string, unknown>;
  tagMap: Record<string, unknown>;
  input: string;
  position: number;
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

function readParserState(raw: {
  result: unknown;
  kind: "scalar" | "sequence" | "mapping" | null;
  tag: string | null;
}): ParserState {
  const extra = raw as Record<string, unknown>;
  return {
    result: raw.result,
    kind: raw.kind,
    tag: raw.tag,
    anchor: typeof extra.anchor === "string" ? extra.anchor : null,
    anchorMap: isMapping(extra.anchorMap) ? extra.anchorMap : {},
    tagMap: isMapping(extra.tagMap) ? extra.tagMap : {},
    input: typeof extra.input === "string" ? extra.input : "",
    position: typeof extra.position === "number" ? extra.position : 0,
  };
}

/** Return true when the non-whitespace, non-comment prefix of `slice` starts with an explicit `!` tag. */
function sliceStartsWithTag(slice: string): boolean {
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < slice.length && slice[i] !== "\n" && slice[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    return ch === "!";
  }
  return false;
}

function isExplicitTag(state: ParserState, openPosition: number): boolean {
  if (state.tag === null || state.tag === "?") return false;
  if (state.tag === "!") return true;
  if (state.kind !== "scalar") return true;
  if (state.tag === "tag:yaml.org,2002:str") return true;
  return sliceStartsWithTag(state.input.slice(openPosition, state.position));
}

function checkClosedNode(
  state: ParserState,
  openPosition: number,
  location: string,
): ResolveOutcome<true> {
  if (state.anchor !== null || Object.keys(state.anchorMap).length > 0) {
    return resolveFailed(
      "invalid-yaml",
      `${location} uses YAML anchors or aliases, which are forbidden`,
      { location },
    );
  }
  if (Object.keys(state.tagMap).length > 0) {
    return resolveFailed(
      "invalid-yaml",
      `${location} uses a YAML %TAG directive, which is forbidden`,
      { location },
    );
  }
  if (isExplicitTag(state, openPosition)) {
    return resolveFailed(
      "invalid-yaml",
      `${location} uses an explicit YAML tag, which is forbidden`,
      { location },
    );
  }
  if (
    state.kind === "scalar" &&
    state.tag === "?" &&
    typeof state.result === "string" &&
    UNQUOTED_DATE.test(state.result)
  ) {
    return resolveFailed(
      "invalid-yaml",
      `${location} contains an unquoted date scalar (quote dates as strings)`,
      { location },
    );
  }
  return ok(true);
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
    if (key === "<<") {
      return resolveFailed(
        "duplicate-key",
        `${location} uses YAML merge key (<<:), which is forbidden`,
        { field: nextPath, location },
      );
    }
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

/** Check js-yaml's structured YAMLException.reason (not the snippet-bearing message). */
function isDuplicateMappingError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "YAMLException") return false;
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === "string" && reason === "duplicated mapping key";
}

/** Parse YAML strictly, enforcing size, depth, node, alias, tag, merge-key and duplicate-key rules. */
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

  let rejected: ResolveOutcome<never> | null = null;
  const openPositions: number[] = [];
  let openedNodes = 0;

  let parsed: unknown;
  try {
    parsed = load(text, {
      schema: CORE_SCHEMA,
      listener(event, rawState) {
        const state = readParserState(rawState);
        if (event === "open") {
          openedNodes += 1;
          if (openedNodes > MAX_YAML_NODES) {
            rejected = invalidAt(
              location,
              "",
              `exceeds the maximum node limit of ${MAX_YAML_NODES}`,
            );
            throw new JigError(
              "strict-yaml-rejected",
              "strict YAML node limit exceeded",
            );
          }
          openPositions.push(state.position);
          return;
        }
        const openPosition = openPositions.pop() ?? 0;
        const checked = checkClosedNode(state, openPosition, location);
        if (!checked.ok) {
          rejected = checked;
          throw new JigError(
            "strict-yaml-rejected",
            "strict YAML policy violation",
          );
        }
      },
    });
  } catch (error) {
    if (rejected !== null) return rejected;
    const message = error instanceof Error ? error.message : String(error);
    if (isDuplicateMappingError(error)) {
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
