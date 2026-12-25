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

const GRAPHQL_ENDPOINT =
  /^(?:https?:\/\/[^/]+\/|\/)?(?:api\/)?graphql(?:[?#].*)?$/is;

function isGraphqlEndpoint(args: string[]): boolean {
  return args.some((arg) => GRAPHQL_ENDPOINT.test(arg));
}

/** Whether an endpoint's own query string may carry a document. */
function endpointCarriesQuery(arg: string): boolean {
  if (!GRAPHQL_ENDPOINT.test(arg)) return false;
  const search = arg.split("?").slice(1).join("?").replaceAll(";", "&");
  // An expansion's text is not encoded, so its value can add a parameter.
  if (search.includes(EXPANDED)) return true;
  return [...new URLSearchParams(search).keys()].some((key) =>
    /^\s*query(?:\[|$)/i.test(key),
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

const GRAPHQL_IGNORED = /(?:[ \t\r\n,\uFEFF]+|#[^\r\n]*)/y;
const GRAPHQL_NAME = /[A-Za-z_][A-Za-z0-9_]*/y;
const GRAPHQL_NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

function matchAt(
  pattern: RegExp,
  source: string,
  index: number,
): string | null {
  pattern.lastIndex = index;
  return pattern.exec(source)?.[0] ?? null;
}

function endOfBlockString(source: string, index: number): number | null {
  while (index < source.length) {
    if (source.startsWith('\\"""', index)) index += 4;
    else if (source.startsWith('"""', index)) return index + 3;
    else index++;
  }
  return null;
}

function endOfQuotedString(source: string, index: number): number | null {
  while (index < source.length) {
    switch (source[index]) {
      case "\n":
      case "\r":
        return null;
      case '"':
        return index + 1;
      case "\\":
        index += 2;
        break;
      default:
        index++;
    }
  }
  return null;
}

function endOfString(source: string, index: number): number | null {
  return source.startsWith('"""', index)
    ? endOfBlockString(source, index + 3)
    : endOfQuotedString(source, index + 1);
}

function unquotedToken(source: string, index: number): GraphqlToken | null {
  if (source.startsWith("...", index)) return { kind: "...", value: "..." };
  const ch = source.charAt(index);
  if ("!$&():=@[|]{}".includes(ch)) return { kind: "punct", value: ch };
  const name = matchAt(GRAPHQL_NAME, source, index);
  if (name !== null) return { kind: "name", value: name };
  const number = matchAt(GRAPHQL_NUMBER, source, index);
  return number === null ? null : { kind: "number", value: number };
}

/** Tokenize a GraphQL executable document; null on lexical error. */
function tokenizeGraphql(source: string): GraphqlToken[] | null {
  const tokens: GraphqlToken[] = [];
  let index = 0;
  while (index < source.length) {
    const ignored = matchAt(GRAPHQL_IGNORED, source, index);
    if (ignored !== null) {
      index += ignored.length;
      continue;
    }
    if (source[index] === '"') {
      const end = endOfString(source, index);
      if (end === null) return null;
      tokens.push({ kind: "string", value: "" });
      index = end;
      continue;
    }
    const token = unquotedToken(source, index);
    if (token === null) return null;
    tokens.push(token);
    index += token.value.length;
  }
  return tokens;
}

interface SelectionSummary {
  fields: Set<string>;
  spreads: Set<string>;
}

function emptySelection(): SelectionSummary {
  return { fields: new Set(), spreads: new Set() };
}

const CLOSING_PUNCTUATION = new Map([
  ["(", ")"],
  ["{", "}"],
  ["[", "]"],
]);
const CLOSERS = new Set(CLOSING_PUNCTUATION.values());

/**
 * Reads just enough of an executable document to identify mutation root
 * fields. Arguments, variables and child field selections are skipped with
 * balanced delimiters. Inline fragments remain at the same field level.
 */
class GraphqlDocument {
  private readonly tokens: GraphqlToken[];
  private pos = 0;
  private readonly mutations = emptySelection();
  private readonly fragments = new Map<string, SelectionSummary>();

  constructor(tokens: GraphqlToken[]) {
    this.tokens = tokens;
  }

  private peek(): GraphqlToken | undefined {
    return this.tokens[this.pos];
  }

  private isPunct(value: string): boolean {
    const token = this.peek();
    return token?.kind === "punct" && token.value === value;
  }

  private takePunct(value: string): boolean {
    if (!this.isPunct(value)) return false;
    this.pos++;
    return true;
  }

  private consumeName(): string | null {
    const token = this.peek();
    if (token?.kind !== "name") return null;
    this.pos++;
    return token.value;
  }

  /** Skip a group after its opening punctuation has been consumed. */
  private skipGroup(close: string, depth = 0): boolean {
    if (depth > MAX_GRAPHQL_DEPTH) return false;
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos++];
      if (token?.kind !== "punct") continue;
      if (token.value === close) return true;
      if (CLOSERS.has(token.value)) return false;
      const nestedClose = CLOSING_PUNCTUATION.get(token.value);
      if (nestedClose !== undefined && !this.skipGroup(nestedClose, depth + 1))
        return false;
    }
    return false;
  }

  private skipOptionalGroup(open: string, close: string): boolean {
    return !this.takePunct(open) || this.skipGroup(close);
  }

  private skipDirectives(): boolean {
    while (this.takePunct("@")) {
      if (this.consumeName() === null || !this.skipOptionalGroup("(", ")"))
        return false;
    }
    return true;
  }

  private collectSpread(target: SelectionSummary, depth: number): boolean {
    this.pos++; // ...
    const name = this.consumeName();
    if (name !== null && name !== "on") {
      target.spreads.add(name);
      return this.skipDirectives();
    }
    if (name === "on" && this.consumeName() === null) return false;
    return this.skipDirectives() && this.collectSelection(target, depth + 1);
  }

  private collectField(target: SelectionSummary): boolean {
    const first = this.consumeName();
    if (first === null) return false;
    const field = this.takePunct(":") ? this.consumeName() : first;
    if (field === null) return false;
    target.fields.add(field.toLowerCase());
    return (
      this.skipOptionalGroup("(", ")") &&
      this.skipDirectives() &&
      this.skipOptionalGroup("{", "}")
    );
  }

  private collectSelection(target: SelectionSummary, depth = 0): boolean {
    if (depth > MAX_GRAPHQL_DEPTH || !this.takePunct("{")) return false;
    while (this.pos < this.tokens.length) {
      if (this.takePunct("}")) return true;
      const parsed =
        this.peek()?.kind === "..."
          ? this.collectSpread(target, depth)
          : this.collectField(target);
      if (!parsed) return false;
    }
    return false;
  }

  private collectFragment(): boolean {
    const name = this.consumeName();
    if (name === null || name === "on" || this.consumeName() !== "on")
      return false;
    if (this.consumeName() === null || !this.skipDirectives()) return false;
    if (this.fragments.has(name)) return false;
    const summary = emptySelection();
    if (!this.collectSelection(summary)) return false;
    this.fragments.set(name, summary);
    return true;
  }

  private readDefinition(): boolean {
    // A shorthand selection set is a query.
    if (this.takePunct("{")) return this.skipGroup("}");
    const keyword = this.consumeName();
    if (keyword === "fragment") return this.collectFragment();
    if (
      keyword !== "query" &&
      keyword !== "subscription" &&
      keyword !== "mutation"
    )
      return false;
    this.consumeName(); // Optional operation name.
    if (!this.skipOptionalGroup("(", ")") || !this.skipDirectives())
      return false;
    return keyword === "mutation"
      ? this.collectSelection(this.mutations)
      : this.takePunct("{") && this.skipGroup("}");
  }

  mutationRootFields(): Set<string> | null {
    while (this.pos < this.tokens.length) {
      if (!this.readDefinition()) return null;
    }

    const rootFields = new Set(this.mutations.fields);
    const visited = new Set<string>();
    const queue = [...this.mutations.spreads];
    while (queue.length > 0) {
      const name = queue.pop();
      if (name === undefined || visited.has(name)) continue;
      visited.add(name);
      const fragment = this.fragments.get(name);
      if (fragment === undefined) return null;
      for (const field of fragment.fields) rootFields.add(field);
      for (const spread of fragment.spreads) queue.push(spread);
    }
    return rootFields;
  }
}

/** Lowercased root mutation fields, or null when the guard cannot parse the document. */
function mutationRootFields(source: string): Set<string> | null {
  const tokens = tokenizeGraphql(source);
  return tokens === null
    ? null
    : new GraphqlDocument(tokens).mutationRootFields();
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
    if (/^query(?:\[|=@)/i.test(field)) return null;
    if (/^query=/i.test(field)) queries.push(field.slice("query=".length));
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

function queryRefusal(query: string, hook: boolean): string | null {
  if (GRAPHQL_PLACEHOLDER.test(stripGraphqlLiterals(query)))
    return UNREADABLE_QUERY_REFUSAL;
  const fields = mutationRootFields(query);
  if (fields === null) return UNINSPECTABLE_REQUEST_REFUSAL;
  for (const field of fields) {
    if (GRAPHQL_MERGE_FIELDS.has(field)) return FORGE_MERGE_REFUSAL;
  }
  if (hook && fields.has(GRAPHQL_RESOLVE_THREAD_FIELD))
    return THREAD_RESOLUTION_REFUSAL;
  return null;
}

/** Only the hook guards thread resolution. The shim also runs inside
 * resolve-thread.ts after the reply check has passed. */
export function graphqlRefusal(
  args: string[],
  readStdin: StdinReader | undefined,
  hook: boolean,
): string | null {
  if (!isGraphqlEndpoint(args)) return null;
  if (args.some(endpointCarriesQuery)) return UNINSPECTABLE_REQUEST_REFUSAL;
  if (expandedQuery(args)) return UNREADABLE_QUERY_REFUSAL;

  const queries = requestQueries(args, readStdin);
  if (!queries) return UNINSPECTABLE_REQUEST_REFUSAL;
  for (const query of queries) {
    const refusal = queryRefusal(query, hook);
    if (refusal !== null) return refusal;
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
