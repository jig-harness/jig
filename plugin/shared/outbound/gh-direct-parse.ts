/**
 * Pure request parsing for the direct HTTP/2 GitHub read transport: classifies
 * captured `gh api` invocations into read-only REST GET or GraphQL read POST
 * requests, or returns `null` so mutations and unsupported flags fall back to
 * the `gh` CLI.
 */
import { swallow } from "../errors.ts";
import { isRecord } from "../guards.ts";
import { githubHost } from "./github-credential.ts";
import { writesOrStreams } from "./graphql-document.ts";
import { repoOfName } from "./github-scope.ts";

export type Env = Record<string, string | undefined>;

export interface DirectParseOptions {
  cwd?: string;
  stdin?: string;
  stdinInherit?: boolean;
  stdout?: "pipe" | "inherit" | "ignore";
  onOutput?: (text: string) => void;
  /**
   * The repository a `{owner}`/`{repo}` placeholder expands from, already
   * resolved by the caller from this invocation's Git context. Parsing stays
   * pure and synchronous: it never runs a Git probe of its own, so an
   * in-process call cannot block on one. `undefined` means the caller did not
   * resolve it, and a placeholder then leaves the call to the `gh` CLI.
   */
  repoSlug?: string | null;
}

export type DirectApiRequest =
  | {
      kind: "rest";
      include: boolean;
      headers: Array<[string, string]>;
      url: string;
      host: string;
    }
  | {
      kind: "graphql";
      include: boolean;
      headers: Array<[string, string]>;
      url: string;
      host: string;
      body: string;
    }
  | {
      kind: "invalid-url";
      reason: string;
    };

interface ApiBase {
  restBase: string;
  graphqlUrl: string;
  origin: string;
  host: string;
}

interface ParsedField {
  raw: boolean;
  entry: string;
}

interface RawFlags {
  include: boolean;
  method: string | null;
  headers: Array<[string, string]>;
  fields: ParsedField[];
  stdinInput: boolean;
  route: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * The API base a `JIG_GITHUB_API_URL` override names, or `null` when it may
 * not receive the token. An override is a controlled test seam: only a
 * loopback host is accepted, so the credential can never be sent to an
 * unrelated HTTPS server or an internal service.
 */
function parseOverrideApiBase(override: string): ApiBase | null {
  if (!URL.canParse(override)) return null;
  const at = new URL(override);
  if (at.username !== "" || at.password !== "") return null;
  if (!LOOPBACK_HOSTS.has(at.hostname)) return null;
  if (at.protocol !== "https:" && at.protocol !== "http:") return null;
  const base = override.replace(/\/+$/, "");
  const graphqlUrl = /\/api\/v3$/.test(base)
    ? base.replace(/\/api\/v3$/, "/api/graphql")
    : `${base}/graphql`;
  return { restBase: base, graphqlUrl, origin: at.origin, host: at.host };
}

function resolveApiBase(env: Env): ApiBase | null {
  const override = (env.JIG_GITHUB_API_URL ?? "").trim();
  if (override !== "") return parseOverrideApiBase(override);
  const host = githubHost(env);
  if (host === "github.com" || host.endsWith(".ghe.com")) {
    const restBase = `https://api.${host}`;
    return {
      restBase,
      graphqlUrl: `${restBase}/graphql`,
      origin: restBase,
      host,
    };
  }
  const origin = `https://${host}`;
  return {
    restBase: `${origin}/api/v3`,
    graphqlUrl: `${origin}/api/graphql`,
    origin,
    host,
  };
}

function splitHeaderPair(raw: string): [string, string] | null {
  const idx = raw.indexOf(":");
  if (idx <= 0) return null;
  const name = raw.slice(0, idx).trim();
  const value = raw.slice(idx + 1).trim();
  if (name === "" || /[\r\n]/.test(name) || /[\r\n]/.test(value)) return null;
  return [name, value];
}

function takeShortAttached(
  arg: string,
  shortFlag: string,
  index: number,
): { value: string; nextIndex: number } | null {
  if (shortFlag === "" || !arg.startsWith(shortFlag) || arg.length <= 2) {
    return null;
  }
  const rest = arg.slice(2);
  return {
    value: rest.startsWith("=") ? rest.slice(1) : rest,
    nextIndex: index,
  };
}

function takeFlagValue(
  args: readonly string[],
  index: number,
  shortFlag: string,
  longFlag: string,
): { value: string; nextIndex: number } | null {
  const arg = args[index] ?? "";
  if (arg === shortFlag || arg === longFlag) {
    const next = args[index + 1];
    return next === undefined ? null : { value: next, nextIndex: index + 1 };
  }
  if (arg.startsWith(`${longFlag}=`)) {
    return { value: arg.slice(longFlag.length + 1), nextIndex: index };
  }
  return takeShortAttached(arg, shortFlag, index);
}

interface FlagAccumulator {
  include: boolean;
  method: string | null;
  headers: Array<[string, string]>;
  fields: ParsedField[];
  stdinInput: boolean;
  route: string | null;
}

function consumeValueFlag(
  args: readonly string[],
  i: number,
  acc: FlagAccumulator,
): number | "none" | "invalid" {
  const header = takeFlagValue(args, i, "-H", "--header");
  if (header !== null) {
    const pair = splitHeaderPair(header.value);
    if (pair === null) return "invalid";
    acc.headers.push(pair);
    return header.nextIndex;
  }
  const meth = takeFlagValue(args, i, "-X", "--method");
  if (meth !== null) {
    acc.method = meth.value.toUpperCase();
    return meth.nextIndex;
  }
  const hostFlag = takeFlagValue(args, i, "", "--hostname");
  if (hostFlag !== null) return hostFlag.nextIndex;
  return consumeBodyFlag(args, i, acc);
}

function consumeBodyFlag(
  args: readonly string[],
  i: number,
  acc: FlagAccumulator,
): number | "none" | "invalid" {
  const rawField = takeFlagValue(args, i, "-f", "--raw-field");
  if (rawField !== null) {
    acc.fields.push({ raw: true, entry: rawField.value });
    return rawField.nextIndex;
  }
  const typedField = takeFlagValue(args, i, "-F", "--field");
  if (typedField !== null) {
    acc.fields.push({ raw: false, entry: typedField.value });
    return typedField.nextIndex;
  }
  const input = takeFlagValue(args, i, "", "--input");
  if (input !== null) {
    if (input.value !== "-") return "invalid";
    acc.stdinInput = true;
    return input.nextIndex;
  }
  return "none";
}

function consumeApiArg(
  args: readonly string[],
  i: number,
  acc: FlagAccumulator,
): number | null {
  const arg = args[i] ?? "";
  if (arg === "-i" || arg === "--include") {
    acc.include = true;
    return i;
  }
  const next = consumeValueFlag(args, i, acc);
  if (next === "invalid") return null;
  if (next !== "none") return next;
  if (arg.startsWith("-") || acc.route !== null) return null;
  acc.route = arg;
  return i;
}

function parseRawApiFlags(args: readonly string[]): RawFlags | null {
  if (args[0] !== "api") return null;
  const acc: FlagAccumulator = {
    include: false,
    method: null,
    headers: [],
    fields: [],
    stdinInput: false,
    route: null,
  };
  for (let i = 1; i < args.length; i += 1) {
    const next = consumeApiArg(args, i, acc);
    if (next === null) return null;
    i = next;
  }
  return acc.route === null ? null : { ...acc, route: acc.route };
}

function expandRepoPlaceholders(
  text: string,
  env: Env,
  repoSlug: string | null | undefined,
): string | null {
  if (!text.includes("{owner}") && !text.includes("{repo}")) return text;
  // The CLI resolves a placeholder from this invocation's Git context; the
  // transport pre-resolves that read (asynchronously, under its deadline) and
  // passes it here, so a changed remote is seen at once without a Git probe
  // inside parsing. With no resolved slug, leave the call to the CLI.
  const slug = repoOfName(env.GH_REPO) ?? repoSlug ?? null;
  if (slug === null) return null;
  const slash = slug.indexOf("/");
  if (slash <= 0) return null;
  return text
    .replaceAll("{owner}", slug.slice(0, slash))
    .replaceAll("{repo}", slug.slice(slash + 1));
}

function coerceTypedField(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return value;
}

function isReadGraphqlQuery(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && !writesOrStreams(value)
  );
}

function parseGraphqlStdinBody(
  stdin: string | undefined,
  hasFields: boolean,
): string | null {
  if (typeof stdin !== "string" || hasFields) return null;
  try {
    const parsed: unknown = JSON.parse(stdin);
    if (!isRecord(parsed)) return null;
    return isReadGraphqlQuery(parsed.query) ? stdin : null;
  } catch (err) {
    swallow(err, "direct fetch falls back to gh CLI on non-JSON GraphQL stdin");
    return null;
  }
}

function parseGraphqlFieldEntry(
  field: ParsedField,
  env: Env,
  repoSlug: string | null | undefined,
): { key: string; expanded: string } | null {
  const eq = field.entry.indexOf("=");
  if (eq <= 0) return null;
  const key = field.entry.slice(0, eq);
  if (key.includes("[") || key.includes("]")) return null;
  const rawVal = field.entry.slice(eq + 1);
  if (!field.raw && rawVal.startsWith("@")) return null;
  const expanded = field.raw
    ? rawVal
    : expandRepoPlaceholders(rawVal, env, repoSlug);
  return expanded === null ? null : { key, expanded };
}

function collectGraphqlFields(
  fields: readonly ParsedField[],
  env: Env,
  repoSlug: string | null | undefined,
): {
  query: string | null;
  variables: Record<string, unknown>;
  hasVars: boolean;
} | null {
  let query: string | null = null;
  const variables: Record<string, unknown> = {};
  let hasVars = false;
  for (const field of fields) {
    const entry = parseGraphqlFieldEntry(field, env, repoSlug);
    if (entry === null) return null;
    if (entry.key === "query") {
      query = entry.expanded;
      continue;
    }
    variables[entry.key] = field.raw
      ? entry.expanded
      : coerceTypedField(entry.expanded);
    hasVars = true;
  }
  return { query, variables, hasVars };
}

function buildGraphqlBody(
  flags: RawFlags,
  env: Env,
  opts: DirectParseOptions,
): string | null {
  if (flags.method !== null && flags.method !== "POST") return null;
  if (flags.stdinInput) {
    return parseGraphqlStdinBody(opts.stdin, flags.fields.length > 0);
  }
  const collected = collectGraphqlFields(flags.fields, env, opts.repoSlug);
  if (collected === null || !isReadGraphqlQuery(collected.query)) {
    return null;
  }
  return JSON.stringify(
    collected.hasVars
      ? { query: collected.query, variables: collected.variables }
      : { query: collected.query },
  );
}

function buildRestRequest(
  flags: RawFlags,
  base: ApiBase,
  env: Env,
  repoSlug: string | null | undefined,
): DirectApiRequest | null {
  if (
    (flags.method !== null && flags.method !== "GET") ||
    flags.fields.length > 0 ||
    flags.stdinInput
  ) {
    return null;
  }
  const expanded = expandRepoPlaceholders(flags.route, env, repoSlug);
  if (expanded === null || /\{[^}]+\}/.test(expanded)) return null;
  if (/^https?:\/\//i.test(expanded)) {
    return buildAbsoluteRestRequest(flags, base, expanded);
  }
  return {
    kind: "rest",
    include: flags.include,
    headers: flags.headers,
    url: `${base.restBase}/${expanded.replace(/^\/+/, "")}`,
    host: base.host,
  };
}

function buildAbsoluteRestRequest(
  flags: RawFlags,
  base: ApiBase,
  expanded: string,
): DirectApiRequest {
  if (!URL.canParse(expanded)) {
    return { kind: "invalid-url", reason: `invalid API URL: ${expanded}` };
  }
  const at = new URL(expanded);
  if (at.origin !== base.origin || at.username !== "" || at.password !== "") {
    return {
      kind: "invalid-url",
      reason: `refused off-origin API URL: ${at.origin}`,
    };
  }
  return {
    kind: "rest",
    include: flags.include,
    headers: flags.headers,
    url: expanded,
    host: base.host,
  };
}

function supportsDirectCapture(opts: DirectParseOptions): boolean {
  return (
    (opts.stdout ?? "pipe") === "pipe" &&
    opts.onOutput === undefined &&
    opts.stdinInherit !== true
  );
}

/** Parse a `gh api` invocation into a direct-fetch request, or `null` to fall back to `gh` CLI. */
export function parseDirectApiCall(
  args: readonly string[],
  env: Env,
  opts: DirectParseOptions,
): DirectApiRequest | null {
  if (!supportsDirectCapture(opts)) return null;
  const flags = parseRawApiFlags(args);
  if (flags === null) return null;
  const base = resolveApiBase(env);
  if (base === null) return null;

  if (flags.route.replace(/^\/+/, "") === "graphql") {
    const body = buildGraphqlBody(flags, env, opts);
    if (body === null) return null;
    return {
      kind: "graphql",
      include: flags.include,
      headers: flags.headers,
      url: base.graphqlUrl,
      host: base.host,
      body,
    };
  }
  return buildRestRequest(flags, base, env, opts.repoSlug);
}
