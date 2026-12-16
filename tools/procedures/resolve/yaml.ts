/**
 * Strict, bounded YAML parsing for procedures, catalogs, studies and discovery
 * blocks. Rejects duplicate keys, YAML merge keys (`<<:`), anchors/aliases
 * (`&a`/`*a`), explicit YAML tags (`!!...`), excess size/depth/nodes, and
 * non-JSON scalar types before any schema code runs.
 */
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { load } from "../../../plugin/shared/yaml.ts";
import { type ResolveOutcome, resolveFailed } from "./types.ts";

/** Maximum YAML document size accepted by the resolver (256 KiB). */
export const MAX_YAML_BYTES = 256 * 1024;
const MAX_YAML_DEPTH = 32;
const MAX_YAML_NODES = 10_000;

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

function advanceQuoted(
  line: string,
  index: number,
  quote: "'" | '"',
): { nextIndex: number; closed: boolean } {
  const ch = line[index] ?? "";
  if (quote === '"' && ch === "\\") {
    return { nextIndex: index + 1, closed: false };
  }
  if (ch !== quote) return { nextIndex: index, closed: false };
  if (quote === "'" && line[index + 1] === "'") {
    return { nextIndex: index + 1, closed: false };
  }
  return { nextIndex: index, closed: true };
}

/**
 * Strip single- and double-quoted string bodies and trailing `#` comments from
 * one YAML line so structural tokens (`<<:`, `&anchor`, `*alias`, `!!tag`) can
 * be checked without false positives inside prose strings or comments.
 */
function stripQuotedAndComment(line: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    if (quote !== null) {
      const step = advanceQuoted(line, i, quote);
      i = step.nextIndex;
      if (step.closed) quote = null;
      continue;
    }
    const ch = line[i] ?? "";
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) break;
    out += ch;
  }
  return out;
}

const BLOCK_SCALAR_HEADER = /:\s*[|>][+-]?\d*\s*$/;
const MERGE_KEY = /(?:^|[{,\s])<<\s*:/;
const ANCHOR_OR_ALIAS = /(?:^|[\s,[\]{:])[&*][A-Za-z0-9_-]+/;
const EXPLICIT_TAG = /(?:^|[\s,[\]{:])![A-Za-z0-9_!/-]+/;

function checkForbiddenLineTokens(
  code: string,
  location: string,
): ResolveOutcome<true> {
  if (MERGE_KEY.test(code)) {
    return resolveFailed(
      "duplicate-key",
      `${location} uses YAML merge key (<<:), which is forbidden`,
      { location },
    );
  }
  if (ANCHOR_OR_ALIAS.test(code)) {
    return resolveFailed(
      "invalid-yaml",
      `${location} uses YAML anchors or aliases, which are forbidden`,
      { location },
    );
  }
  if (EXPLICIT_TAG.test(code)) {
    return resolveFailed(
      "invalid-yaml",
      `${location} uses an explicit YAML tag, which is forbidden`,
      { location },
    );
  }
  return ok(true);
}

/** Reject forbidden YAML syntax (merge keys, anchors/aliases, explicit tags) outside block/quoted scalars. */
function checkForbiddenYamlSyntax(
  text: string,
  location: string,
): ResolveOutcome<true> {
  let blockIndent: number | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const indent = rawLine.match(/^ */)?.[0].length ?? 0;
    if (blockIndent !== null) {
      if (rawLine.trim() === "" || indent > blockIndent) continue;
      blockIndent = null;
    }
    const code = stripQuotedAndComment(rawLine);
    const checked = checkForbiddenLineTokens(code, location);
    if (!checked.ok) return checked;
    if (BLOCK_SCALAR_HEADER.test(code)) {
      blockIndent = indent;
    }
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

/** Parse YAML strictly, enforcing size, depth, node, alias, merge-key and duplicate-key rules. */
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
  const syntax = checkForbiddenYamlSyntax(text, location);
  if (!syntax.ok) return syntax;

  let parsed: unknown;
  try {
    parsed = load(text);
  } catch (error) {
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
