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

const GRAPHQL_MERGE_MUTATION =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/i;
const GRAPHQL_PLACEHOLDER = /\{(?:owner|repo|branch)\}/;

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
  if (args.some((arg) => GRAPHQL_MERGE_MUTATION.test(arg)))
    return FORGE_MERGE_REFUSAL;
  if (expandedQuery(args)) return UNREADABLE_QUERY_REFUSAL;

  const queries = requestQueries(args, readStdin);
  if (!queries) return UNINSPECTABLE_REQUEST_REFUSAL;
  for (const query of queries) {
    const code = stripGraphqlLiterals(query);
    if (GRAPHQL_MERGE_MUTATION.test(code)) return FORGE_MERGE_REFUSAL;
    if (GRAPHQL_PLACEHOLDER.test(code)) return UNREADABLE_QUERY_REFUSAL;
    if (hook && /\bresolveReviewThread\b/i.test(code))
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
