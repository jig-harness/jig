/**
 * The `gh api graphql` request guard: merge mutations are refused inline or
 * in any readable request document, and a request document the guard cannot
 * read is refused rather than passed. A readable non-merge document is allowed.
 */

import { readFileSync, statSync } from "node:fs";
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
  "drive pass guard: refusing a GraphQL request the guard could not read; pass the request as literal text";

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

const MAX_REQUEST_BYTES = 1024 * 1024;

const GRAPHQL_MERGE_MUTATION =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/i;
const GRAPHQL_PLACEHOLDER = /\{(?:owner|repo|branch)\}/;

export type StdinReader = () => string | null;
export type FileReader = (path: string) => string | null;
type RequestDocument = { readable: true; text: string } | { readable: false };

export function readRequestFile(path: string): string | null {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_REQUEST_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch (error) {
    swallow(error, "a GraphQL request file could not be read");
    return null;
  }
}

function readStdinText(readStdin?: StdinReader): string | null {
  if (readStdin === undefined) return null;
  try {
    const text = readStdin();
    return typeof text === "string" ? text : null;
  } catch (error) {
    swallow(error, "standard input for a GraphQL request could not be read");
    return null;
  }
}

function inputTargets(args: string[]): string[] {
  const targets: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--input") {
      targets.push(args[index + 1] ?? "");
      index++;
    } else if (arg.startsWith("--input=")) {
      targets.push(arg.slice("--input=".length));
    } else if (
      API_OPTIONS_WITH_VALUE.has(arg) ||
      shortOptionConsumesNext(arg, API_OPTIONS_WITH_VALUE)
    ) {
      index++;
    }
  }
  return targets;
}

function responseQuery(body: string): RequestDocument {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed) || typeof parsed.query !== "string")
      return { readable: false };
    return parsed.query.includes(EXPANDED)
      ? { readable: false }
      : { readable: true, text: parsed.query };
  } catch (error) {
    swallow(error, "a GraphQL request body could not be parsed as JSON");
    return { readable: false };
  }
}

function requestDocuments(
  args: string[],
  readStdin?: StdinReader,
  readFile: FileReader = readRequestFile,
): RequestDocument[] {
  const documents: RequestDocument[] = [];
  const inlineText = (text: string | null): RequestDocument =>
    text === null || text.includes(EXPANDED)
      ? { readable: false }
      : { readable: true, text };
  for (const text of apiValues(args, FIELD_OPTION)) {
    const eq = text.indexOf("=");
    if (eq < 0 || text.slice(0, eq) !== "query") continue;
    const value = text.slice(eq + 1);
    if (value.startsWith("@")) {
      const path = value.slice(1);
      documents.push(
        inlineText(path === "-" ? readStdinText(readStdin) : readFile(path)),
      );
    } else {
      documents.push(inlineText(value));
    }
  }
  for (const target of inputTargets(args)) {
    const body = target === "-" ? readStdinText(readStdin) : readFile(target);
    documents.push(body === null ? { readable: false } : responseQuery(body));
  }
  return documents;
}

export function graphqlRefusal(
  args: string[],
  readStdin?: StdinReader,
  readFile?: FileReader,
): string | null {
  if (!isGraphqlEndpoint(args)) return null;
  if (args.some((arg) => GRAPHQL_MERGE_MUTATION.test(arg))) {
    return FORGE_MERGE_REFUSAL;
  }
  let unreadable = false;
  let placeholder = false;
  for (const doc of requestDocuments(args, readStdin, readFile)) {
    if (!doc.readable) {
      unreadable = true;
      continue;
    }
    const code = stripGraphqlLiterals(doc.text);
    if (GRAPHQL_MERGE_MUTATION.test(code)) return FORGE_MERGE_REFUSAL;
    if (GRAPHQL_PLACEHOLDER.test(code)) placeholder = true;
  }
  if (unreadable)
    return expandedQuery(args)
      ? UNREADABLE_QUERY_REFUSAL
      : UNINSPECTABLE_REQUEST_REFUSAL;
  if (placeholder) return UNREADABLE_QUERY_REFUSAL;
  return expandedQuery(args) ? UNREADABLE_QUERY_REFUSAL : null;
}

/**
 * Refuse direct `gh api graphql` `resolveReviewThread` calls from a pass's
 * shell tool so thread resolution goes through `resolve-thread.ts`. Kept at
 * the hook command layer so `resolve-thread.ts` itself can still run its own
 * `gh api graphql` subprocess once the reply check passes.
 */
function stripGraphqlLiterals(query: string): string {
  // One pass in source order, so a quote inside a comment (or a comment
  // marker inside a string) cannot hide executable text.
  return query.replace(
    /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n])*"|#[^\r\n]*/g,
    " ",
  );
}

export function threadResolutionRefusal(
  name: string,
  args: string[],
  readStdin?: StdinReader,
  readFile?: FileReader,
): string | null {
  if (name !== "gh" || args[0] !== "api" || !isGraphqlEndpoint(args)) {
    return null;
  }
  let placeholder = false;
  let resolvesThread = false;
  let unreadable = false;
  for (const doc of requestDocuments(args, readStdin, readFile)) {
    if (!doc.readable) {
      unreadable = true;
      continue;
    }
    const code = stripGraphqlLiterals(doc.text);
    // `gh` expands {owner}, {repo} and {branch} in typed field values before
    // sending, so such a placeholder can become a mutation name.
    if (GRAPHQL_PLACEHOLDER.test(code)) placeholder = true;
    if (/\bresolveReviewThread\b/i.test(code)) resolvesThread = true;
  }
  if (placeholder) return UNREADABLE_QUERY_REFUSAL;
  if (resolvesThread) return THREAD_RESOLUTION_REFUSAL;
  if (unreadable) return UNINSPECTABLE_REQUEST_REFUSAL;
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
