/** Inspect the query that a guarded gh api graphql call will send. */
import { EXPANDED } from "./drive-pass-quoting.ts";
import { swallow } from "./errors.ts";
import { isRecord } from "./guards.ts";

export const FORGE_MERGE_REFUSAL =
  "drive pass guard: refusing direct forge merge; a person merges the pull request";

const THREAD_RESOLUTION_REFUSAL =
  "drive pass guard: refusing direct review-thread resolution; resolve threads only through resolve-thread.ts";

const UNREADABLE_QUERY_REFUSAL =
  "drive pass guard: refusing a GraphQL query built by an expansion; pass it as literal, single-quoted text";

const UNINSPECTABLE_REQUEST_REFUSAL =
  "drive pass guard: refusing a GraphQL request the guard could not read; use a literal query or pass up to 1 MiB of JSON on standard input";

export const API_OPTIONS_WITH_VALUE = new Set([
  ...["-f", "-F", "--field", "--raw-field", "--input", "--hostname"],
  ...["-H", "--header", "-q", "--jq", "-t", "--template"],
  ...["-X", "--method", "-p", "--preview", "--cache"],
]);

// `-i` takes no value, so another short option may be bundled after it.
export const FIELD_OPTION = /^(?:-i*[fF]=?|--(?:raw-)?field(?:=|$))(.*)$/s;

/** The values `gh api` reads for an option, however it is spelled. */
export function apiValues(args: string[], option: RegExp): string[] {
  return args.flatMap((arg, index) => {
    const match = option.exec(arg);
    return match === null ? [] : [match[1] || (args[index + 1] ?? "")];
  });
}

/** An expansion that can supply the query: its field, or a whole argument. */
function expandedQuery(args: string[]): boolean {
  const field = apiValues(args, FIELD_OPTION).some((text) => {
    const [key = ""] = text.split("=", 1);
    return (
      key.includes(EXPANDED) || (key === "query" && text.includes(EXPANDED))
    );
  });
  return (
    field ||
    args.some(
      (arg, index) =>
        arg.startsWith(EXPANDED) &&
        !API_OPTIONS_WITH_VALUE.has(args[index - 1] ?? ""),
    )
  );
}

function isGraphqlEndpoint(args: string[]): boolean {
  return args.some((arg) =>
    /^(?:https?:\/\/[^/]+\/|\/)?(?:api\/)?graphql(?:[?#].*)?$/i.test(arg),
  );
}

const GRAPHQL_MERGE_FIELDS = new Set([
  "mergepullrequest",
  "enablepullrequestautomerge",
]);
const GRAPHQL_RESOLVE_THREAD_FIELD = "resolvereviewthread";
const GRAPHQL_PLACEHOLDER = /\{(?:owner|repo|branch)\}/;
const MAX_GRAPHQL_DEPTH = 64;

type GraphqlToken =
  | { kind: "name"; value: string }
  | { kind: "string" | "number" | "..." | "punct"; value: string };

/** Tokenize a GraphQL executable document; null on lexical error. */
function tokenizeGraphql(source: string): GraphqlToken[] | null {
  const tokens: GraphqlToken[] = [];
  let index = 0;
  while (index < source.length) {
    const ch = source[index] ?? "";
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === "," ||
      ch === "\uFEFF"
    ) {
      index++;
      continue;
    }
    if (ch === "#") {
      while (
        index < source.length &&
        source[index] !== "\n" &&
        source[index] !== "\r"
      )
        index++;
      continue;
    }
    if (source.startsWith('"""', index)) {
      index += 3;
      let closed = false;
      while (index < source.length) {
        if (source.startsWith('\\"""', index)) {
          index += 4;
          continue;
        }
        if (source.startsWith('"""', index)) {
          index += 3;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) return null;
      tokens.push({ kind: "string", value: "" });
      continue;
    }
    if (ch === '"') {
      index++;
      let closed = false;
      while (index < source.length) {
        const cur = source[index] ?? "";
        if (cur === "\n" || cur === "\r") return null;
        if (cur === "\\") {
          index += 2;
          continue;
        }
        if (cur === '"') {
          index++;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) return null;
      tokens.push({ kind: "string", value: "" });
      continue;
    }
    if (source.startsWith("...", index)) {
      tokens.push({ kind: "...", value: "..." });
      index += 3;
      continue;
    }
    if ("!$&():=@[|]{}".includes(ch)) {
      tokens.push({ kind: "punct", value: ch });
      index++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = index++;
      while (index < source.length && /[A-Za-z0-9_]/.test(source[index] ?? ""))
        index++;
      tokens.push({ kind: "name", value: source.slice(start, index) });
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const match =
        /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
          source.slice(index),
        );
      if (match === null) return null;
      tokens.push({ kind: "number", value: match[0] });
      index += match[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

interface SelectionSummary {
  fields: Set<string>;
  spreads: Set<string>;
}

/**
 * Lowercased root field names reachable from any `mutation` operation in
 * `source` (including through inline and named fragments), or null when the
 * document cannot be parsed so the caller fails closed.
 */
function mutationRootFields(source: string): Set<string> | null {
  const tokens = tokenizeGraphql(source);
  if (tokens === null) return null;
  let pos = 0;
  const peek = (): GraphqlToken | undefined => tokens[pos];
  const isPunct = (value: string): boolean => {
    const token = peek();
    return token?.kind === "punct" && token.value === value;
  };
  const consumeName = (): string | null => {
    const token = peek();
    if (token?.kind !== "name") return null;
    pos++;
    return token.value;
  };
  const skipBalanced = (open: string, close: string, depth = 0): boolean => {
    if (depth > MAX_GRAPHQL_DEPTH || !isPunct(open)) return false;
    pos++;
    while (pos < tokens.length) {
      const token = peek();
      if (token?.kind === "punct") {
        if (token.value === close) {
          pos++;
          return true;
        }
        if (token.value === "(") {
          if (!skipBalanced("(", ")", depth + 1)) return false;
          continue;
        }
        if (token.value === "{") {
          if (!skipBalanced("{", "}", depth + 1)) return false;
          continue;
        }
        if (token.value === "[") {
          if (!skipBalanced("[", "]", depth + 1)) return false;
          continue;
        }
        if (token.value === ")" || token.value === "}" || token.value === "]")
          return false;
      }
      pos++;
    }
    return false;
  };
  const skipDirectives = (): boolean => {
    while (isPunct("@")) {
      pos++;
      if (consumeName() === null) return false;
      if (isPunct("(") && !skipBalanced("(", ")")) return false;
    }
    return true;
  };
  const collectSelection = (
    target: SelectionSummary,
    depth: number,
  ): boolean => {
    if (depth > MAX_GRAPHQL_DEPTH || !isPunct("{")) return false;
    pos++;
    while (pos < tokens.length) {
      if (isPunct("}")) {
        pos++;
        return true;
      }
      if (peek()?.kind === "...") {
        pos++;
        const next = peek();
        if (next?.kind === "name" && next.value !== "on") {
          pos++;
          target.spreads.add(next.value);
          if (!skipDirectives()) return false;
          continue;
        }
        if (next?.kind === "name" && next.value === "on") {
          pos++;
          if (consumeName() === null) return false;
        }
        if (!skipDirectives()) return false;
        if (!collectSelection(target, depth + 1)) return false;
        continue;
      }
      const first = consumeName();
      if (first === null) return false;
      let fieldName = first;
      if (isPunct(":")) {
        pos++;
        const actual = consumeName();
        if (actual === null) return false;
        fieldName = actual;
      }
      target.fields.add(fieldName.toLowerCase());
      if (isPunct("(") && !skipBalanced("(", ")")) return false;
      if (!skipDirectives()) return false;
      if (isPunct("{") && !skipBalanced("{", "}")) return false;
    }
    return false;
  };

  const mutations: SelectionSummary = { fields: new Set(), spreads: new Set() };
  const fragments = new Map<string, SelectionSummary>();

  while (pos < tokens.length) {
    if (isPunct("{")) {
      // Shorthand selection set is always a `query`, never a `mutation`.
      if (!skipBalanced("{", "}")) return null;
      continue;
    }
    const keyword = consumeName();
    if (keyword === "query" || keyword === "subscription") {
      if (peek()?.kind === "name") pos++;
      if (isPunct("(") && !skipBalanced("(", ")")) return null;
      if (!skipDirectives()) return null;
      if (!skipBalanced("{", "}")) return null;
      continue;
    }
    if (keyword === "mutation") {
      if (peek()?.kind === "name") pos++;
      if (isPunct("(") && !skipBalanced("(", ")")) return null;
      if (!skipDirectives()) return null;
      if (!collectSelection(mutations, 0)) return null;
      continue;
    }
    if (keyword === "fragment") {
      const name = consumeName();
      if (name === null || name === "on") return null;
      if (consumeName() !== "on") return null;
      if (consumeName() === null) return null;
      if (!skipDirectives()) return null;
      const summary: SelectionSummary = {
        fields: new Set(),
        spreads: new Set(),
      };
      if (!collectSelection(summary, 0)) return null;
      fragments.set(name, summary);
      continue;
    }
    return null;
  }

  const rootFields = new Set(mutations.fields);
  const visited = new Set<string>();
  const queue = [...mutations.spreads];
  while (queue.length > 0) {
    const name = queue.pop();
    if (name === undefined || visited.has(name)) continue;
    visited.add(name);
    const fragment = fragments.get(name);
    if (fragment === undefined) return null;
    for (const field of fragment.fields) rootFields.add(field);
    for (const spread of fragment.spreads) queue.push(spread);
  }
  return rootFields;
}

export type StdinReader = () => string | null;

const REQUEST_LIMIT_BYTES = 1024 * 1024;
const REQUEST_DEADLINE_MS = 10_000;

/**
 * The whole request document, or undefined when it is larger than the limit or
 * its writer has not closed the stream by the deadline.
 */
export async function readRequestDocument(
  stream: ReadableStream<Uint8Array>,
  deadlineMs = REQUEST_DEADLINE_MS,
): Promise<Buffer | undefined> {
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deadlineMs);
  });
  const chunks: Uint8Array[] = [];
  let used = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === null) break;
      if (next.done) return Buffer.concat(chunks);
      used += next.value.byteLength;
      if (used > REQUEST_LIMIT_BYTES) break;
      chunks.push(next.value);
    }
    // Not awaited: cancelling a stalled pipe need not settle.
    void reader.cancel();
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The shim replays stdin. A named file could change before gh opens it. */
function stdinQuery(readStdin?: StdinReader): string | null {
  try {
    const body = readStdin?.();
    if (!body) return null;
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) &&
      typeof parsed.query === "string" &&
      parsed.query.trim()
      ? parsed.query
      : null;
  } catch (error) {
    swallow(error, "a GraphQL request could not be read as JSON");
    return null;
  }
}

function stripGraphqlLiterals(query: string): string {
  // One pass in source order, so a quote inside a comment (or a comment
  // marker inside a string) cannot hide executable text.
  return query.replace(
    /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n])*"|#[^\r\n]*/g,
    " ",
  );
}

function requestQueries(
  args: string[],
  readStdin?: StdinReader,
): string[] | null {
  const queries: string[] = [];
  for (const field of apiValues(args, FIELD_OPTION)) {
    if (!/^query=/i.test(field)) continue;
    const value = field.slice("query=".length);
    if (value.startsWith("@")) return null;
    queries.push(value);
  }
  const inputs = apiValues(args, /^--input(?:=(.*)|$)$/s);
  if (inputs.length) {
    if (inputs.length !== 1 || inputs[0] !== "-" || queries.length) return null;
    const query = stdinQuery(readStdin);
    if (!query || query.includes(EXPANDED)) return null;
    queries.push(query);
  }
  return queries;
}

/** Only the hook guards thread resolution. The shim also runs inside
 * resolve-thread.ts after the reply check has passed. */
export function graphqlRefusal(
  args: string[],
  readStdin: StdinReader | undefined,
  hook: boolean,
): string | null {
  if (!isGraphqlEndpoint(args)) return null;
  if (expandedQuery(args)) return UNREADABLE_QUERY_REFUSAL;

  const queries = requestQueries(args, readStdin);
  if (!queries) return UNINSPECTABLE_REQUEST_REFUSAL;
  for (const query of queries) {
    const code = stripGraphqlLiterals(query);
    if (GRAPHQL_PLACEHOLDER.test(code)) return UNREADABLE_QUERY_REFUSAL;
    const fields = mutationRootFields(query);
    if (fields === null) return UNINSPECTABLE_REQUEST_REFUSAL;
    for (const field of fields) {
      if (GRAPHQL_MERGE_FIELDS.has(field)) return FORGE_MERGE_REFUSAL;
    }
    if (hook && fields.has(GRAPHQL_RESOLVE_THREAD_FIELD))
      return THREAD_RESOLUTION_REFUSAL;
  }
  return null;
}

/** Whether a bundled short option consumes the argument that follows it. */
export function shortOptionConsumesNext(
  value: string,
  optionsWithValue: Set<string>,
): boolean {
  if (value.startsWith("--") || value.length <= 2) return false;
  for (let i = 1; i < value.length; i++) {
    if (optionsWithValue.has(`-${value[i]}`)) return i === value.length - 1;
  }
  return false;
}
