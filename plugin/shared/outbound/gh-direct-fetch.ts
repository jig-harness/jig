/**
 * Direct HTTP/2 read transport for governed `gh api` invocations.
 *
 * Eliminates the per-call `gh` CLI subprocess fork + Go startup (~25-40 ms) on
 * eligible read-only REST GET and GraphQL read queries while preserving every
 * ADR-0021 obligation (`traceGhRunner` budget admission, cost ledger, ETag
 * caching, timeout/AbortSignal/RunHandle cancellation, buffer caps, and exact
 * `ghRunFailure` error classification). Falls back cleanly to the wrapped `gh`
 * CLI runner whenever a call mutates, uses unsupported flags (`--jq`,
 * `--template`, `@file`), targets a non-`api` subcommand, or when test doubles
 * or `JIG_GITHUB_TRANSPORT=gh` are active.
 */

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath, { delimiter, join } from "node:path";
import { swallow } from "../errors.ts";
import { currentMs } from "../time.ts";
import type { OutboundFailure } from "./failure.ts";
import { endedFailure } from "./forge-pacing.ts";
import {
  type DirectApiRequest,
  type DirectParseOptions,
  type Env,
  parseDirectApiCall,
} from "./gh-direct-parse.ts";
import { ghConfigDir, githubHost, githubToken } from "./github-credential.ts";
import {
  apiRepo,
  ghRunScope,
  originRepoFresh,
  repoFlag,
  repoOfName,
} from "./github-scope.ts";
import { type GhRun, gitHubHttpFailure, graphQLErrorsClass } from "./github.ts";

export { parseDirectApiCall } from "./gh-direct-parse.ts";

const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const TOKEN_TTL_MS = 15 * 60_000;
const NEGATIVE_TOKEN_TTL_MS = 60_000;
const TOKEN_CACHE_MAX = 32;
const AUTH_TIMEOUT_SEC = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RATE_LIMIT_RE = /rate limit/i;

interface DirectFetchOptions extends DirectParseOptions {
  env?: Env;
  timeoutSec?: number;
  deadlineAt?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
  onSpawn?: (handle: {
    stop: (signal?: NodeJS.Signals) => Promise<boolean>;
    exited: Promise<void>;
  }) => void;
}

interface TokenCacheEntry {
  token: string | null;
  expiresAt: number;
}

const tokenCache = new Map<string, TokenCacheEntry>();
const tokenInFlight = new Map<string, Promise<string | null>>();

/** Reset cached direct-fetch auth tokens (test seam). */
export function resetDirectFetchAuthCache(): void {
  tokenCache.clear();
  tokenInFlight.clear();
}

/**
 * Whether `filePath` is `root` or lies under it, by its spelling alone. Only a
 * whole `..` segment, or another drive or share, leads out: a child's name may
 * begin with two dots. `path` is the platform's own rules unless a test names
 * the other platform's.
 */
export function isWithinDir(
  filePath: string,
  root: string,
  path: typeof nodePath = nodePath,
): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(filePath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isFakeGhPath(ghPath: string | null, env: Env): boolean {
  if (ghPath === null) return false;
  if (
    existsSync(`${ghPath}.fake`) ||
    existsSync(`${ghPath}.fake.json`) ||
    existsSync(`${ghPath.replace(/\.exe$/i, "")}.fake`)
  ) {
    return true;
  }
  const roots = [tmpdir(), env.JIG_TEST_TMPDIR, env.JIG_TEST_TMPDIR_SYSTEM];
  return roots.some((root) => Boolean(root && isWithinDir(ghPath, root)));
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch (err) {
    swallow(
      err,
      "direct fetch PATH probe treats unreadable entry as non-executable",
    );
    return false;
  }
}

function firstExecutableInDir(
  dir: string,
  names: readonly string[],
): string | null {
  for (const name of names) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function findGhOnPath(env: Env): string | null {
  const pathEnv = env.PATH ?? env.Path ?? process.env.PATH ?? "";
  if (pathEnv === "") return null;
  const names =
    process.platform === "win32"
      ? ["gh.exe", "gh.cmd", "gh.bat", "gh"]
      : ["gh"];
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") continue;
    const hit = firstExecutableInDir(dir, names);
    if (hit !== null) return hit;
  }
  return null;
}

/** Whether direct HTTP/2 `fetch()` is enabled for this environment. */
export function directFetchEnabled(env: Env = process.env): boolean {
  const mode = (env.JIG_GITHUB_TRANSPORT ?? "").trim().toLowerCase();
  const flag = (env.JIG_GH_DIRECT_FETCH ?? "").trim().toLowerCase();
  if (mode === "gh" || flag === "0" || flag === "off" || flag === "false") {
    return false;
  }
  if (
    mode === "fetch" ||
    flag === "1" ||
    flag === "on" ||
    flag === "true" ||
    (env.JIG_GITHUB_API_URL ?? "").trim() !== ""
  ) {
    return true;
  }
  if (env.NODE_ENV === "test") return false;
  return !isFakeGhPath(findGhOnPath(env), env);
}

function hostsStatSignature(env: Env): string {
  const path = join(ghConfigDir(env), "hosts.yml");
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (err) {
    swallow(err, "direct fetch treats unreadable gh hosts.yml as missing");
    return "missing";
  }
}

function storeToken(key: string, token: string | null, now: number): void {
  tokenCache.delete(key);
  tokenCache.set(key, {
    token,
    expiresAt: now + (token === null ? NEGATIVE_TOKEN_TTL_MS : TOKEN_TTL_MS),
  });
  if (tokenCache.size > TOKEN_CACHE_MAX) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function extractValidToken(res: GhRun): string | null {
  if (res.code !== 0 || res.timedOut || res.spawnFailed) return null;
  const line = ((res as { stdout?: string }).stdout ?? "").trim();
  return line !== "" && !hasControlOrWhitespace(line) ? line : null;
}

/** Whole seconds left of `deadlineAt`; 0 once it is spent. */
function remainingSec(deadlineAt: number): number {
  return Math.max(0, Math.ceil((deadlineAt - currentMs()) / 1000));
}

/** Resolve `work` with `late` when `deadlineAt` passes or `signal` aborts first, so an awaited probe cannot outlive the call. */
async function withinDeadline<T>(
  work: Promise<T>,
  deadlineAt: number,
  late: T,
  signal?: AbortSignal,
): Promise<T> {
  const leftMs = deadlineAt - currentMs();
  if (leftMs <= 0 || signal?.aborted) return late;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expiry = new Promise<T>((resolveLate) => {
    timer = setTimeout(() => resolveLate(late), leftMs);
    timer.unref?.();
    if (signal !== undefined) {
      onAbort = () => resolveLate(late);
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined)
      signal.removeEventListener("abort", onAbort);
  }
}

function probeAuthToken<T extends GhRun, O>(
  cacheKey: string,
  host: string,
  scope: string | null,
  env: Env,
  cwd: string | undefined,
  cliRun: (argv: string[], options: O) => Promise<T>,
): Promise<string | null> {
  const tokenArgs =
    host === "github.com"
      ? ["auth", "token"]
      : ["auth", "token", "--hostname", host];
  const tokenEnv =
    scope !== null && !env.GH_REPO ? { ...env, GH_REPO: scope } : env;
  // Shared across concurrent callers, so the probe runs with its own lifetime
  // and never inherits the initiating caller's signal, deadline, stdin, or
  // output hooks; each caller bounds its own wait in `withinDeadline`.
  const probeOpts: Record<string, unknown> = {
    env: tokenEnv,
    stderr: "pipe",
    stdout: "pipe",
    timeoutSec: AUTH_TIMEOUT_SEC,
    ...(cwd === undefined ? {} : { cwd }),
  };
  let pending: Promise<string | null>;
  pending = cliRun(tokenArgs, probeOpts as O)
    .then((res) => {
      const valid = extractValidToken(res);
      storeToken(cacheKey, valid, currentMs());
      return valid;
    })
    .catch((err) => {
      swallow(err, "direct fetch auth token probe falls back to gh CLI");
      storeToken(cacheKey, null, currentMs());
      return null;
    })
    .finally(() => {
      if (tokenInFlight.get(cacheKey) === pending) {
        tokenInFlight.delete(cacheKey);
      }
    });
  return pending;
}

interface AuthScope {
  host: string;
  scope: string | null;
  cacheKey: string;
}

/** The host, login scope and cache key a stored-token probe reads for this call. */
function authScope(
  args: readonly string[],
  env: Env,
  opts: DirectFetchOptions,
  origin: string | null | undefined,
): AuthScope {
  const host = githubHost(env);
  const scope = ghRunScope(args, env, opts.cwd, origin);
  const cacheKey = [
    findGhOnPath(env) ?? "",
    host,
    scope ?? "",
    ghConfigDir(env),
    hostsStatSignature(env),
  ].join("\0");
  return { host, scope, cacheKey };
}

/** The in-flight token probe for `cacheKey`, starting one with its own lifetime. */
function startTokenProbe<T extends GhRun, O>(
  cacheKey: string,
  host: string,
  scope: string | null,
  env: Env,
  cwd: string | undefined,
  cliRun: (argv: string[], options: O) => Promise<T>,
): Promise<string | null> {
  const existing = tokenInFlight.get(cacheKey);
  if (existing !== undefined) return existing;
  const pending = probeAuthToken(cacheKey, host, scope, env, cwd, cliRun);
  tokenInFlight.set(cacheKey, pending);
  return pending;
}

async function resolveAuthToken<T extends GhRun, O>(
  args: readonly string[],
  env: Env,
  opts: DirectFetchOptions,
  cliRun: (argv: string[], options: O) => Promise<T>,
  deadlineAt: number,
  origin: string | null | undefined,
): Promise<{ token: string; fromEnv: boolean; cacheKey?: string } | null> {
  const envToken = githubToken(env);
  if (envToken !== null) return { token: envToken, fromEnv: true };

  const { host, scope, cacheKey } = authScope(args, env, opts, origin);
  const cached = tokenCache.get(cacheKey);
  if (cached !== undefined && currentMs() < cached.expiresAt) {
    return cached.token === null
      ? null
      : { token: cached.token, fromEnv: false, cacheKey };
  }
  if (remainingSec(deadlineAt) <= 0 || opts.signal?.aborted) return null;
  const pending = startTokenProbe(cacheKey, host, scope, env, opts.cwd, cliRun);
  const token = await withinDeadline(pending, deadlineAt, null, opts.signal);
  return token === null ? null : { token, fromEnv: false, cacheKey };
}

function formatResponseHead(response: Response): string {
  const lines = [
    `HTTP/2.0 ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
  ];
  response.headers.forEach((value, name) => {
    lines.push(`${name}: ${value}`);
  });
  return `${lines.join("\r\n")}\r\n\r\n`;
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; exceeded: true }> {
  const declared = Number.parseInt(
    response.headers.get("content-length") ?? "",
    10,
  );
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch((err) => {
      swallow(err, "direct fetch ignores cancel error on oversized response");
    });
    return { ok: false, exceeded: true };
  }
  if (response.body === null) return { ok: true, text: "" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch((err) => {
          swallow(
            err,
            "direct fetch ignores reader cancel error after buffer cap",
          );
        });
        return { ok: false, exceeded: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

function buildRequestHeaders(
  req: Extract<DirectApiRequest, { kind: "rest" | "graphql" }>,
  token: string,
): Headers {
  const headers = new Headers();
  let hasAccept = false;
  for (const [name, value] of req.headers) {
    if (name.toLowerCase() === "accept") hasAccept = true;
    headers.append(name, value);
  }
  if (!hasAccept) headers.set("Accept", "application/vnd.github+json");
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  if (!headers.has("User-Agent")) headers.set("User-Agent", "jig-direct-fetch");
  if (req.kind === "graphql") {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

function errorMessageFromBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const msg = (parsed as { message?: unknown }).message;
      if (typeof msg === "string" && msg.trim() !== "") return msg.trim();
    }
  } catch {
    // Non-JSON error bodies fall back to status text.
  }
  return "";
}

const GQL_CLASS_PREFIX: Record<string, string> = {
  "not-found": "not found",
  "rate-limited": "RATE_LIMITED",
  "too-costly": "HTTP 504",
  "server-fault": "HTTP 503",
  unauthorized: "forbidden",
};

function formatGraphqlErrorSummary(errors: readonly unknown[]): string {
  const types = errors
    .map((entry) =>
      typeof (entry as { type?: unknown } | null)?.type === "string"
        ? ((entry as { type: string }).type ?? "").trim()
        : "",
    )
    .filter((t) => t !== "");
  const first = errors[0] as { message?: unknown } | null;
  const msg =
    typeof first?.message === "string" && first.message.trim() !== ""
      ? first.message.trim()
      : "GraphQL error";
  const prefix = GQL_CLASS_PREFIX[graphQLErrorsClass(types)] ?? types[0] ?? "";
  return prefix ? `gh: ${prefix}: ${msg}` : `gh: ${msg}`;
}

function graphqlErrorsLine(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const errors = (parsed as { errors?: unknown }).errors;
    return Array.isArray(errors) && errors.length > 0
      ? formatGraphqlErrorSummary(errors)
      : null;
  } catch (err) {
    swallow(err, "direct fetch falls back when GraphQL error body is non-JSON");
    return null;
  }
}

function makeRunResult<T extends GhRun>(fields: {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  bufferExceeded?: boolean;
  httpStatus?: number;
  held?: OutboundFailure;
}): T {
  const tail = fields.stderr.trimEnd();
  return {
    code: fields.code,
    stdout: fields.stdout,
    stderr: fields.stderr,
    timedOut: fields.timedOut,
    bufferExceeded: fields.bufferExceeded ?? false,
    spawnFailed: false,
    stderrTail: tail,
    ...(fields.held === undefined ? {} : { held: fields.held }),
    ...(fields.httpStatus === undefined
      ? {}
      : { httpStatus: fields.httpStatus }),
  } as unknown as T;
}

function formatHttpErrorLine(
  response: Response,
  body: string,
  tookMs: number,
): string {
  const status = response.status;
  const httpFailure = gitHubHttpFailure(status, response.headers, body, tookMs);
  const bodyMsg = errorMessageFromBody(body);
  const base = bodyMsg || response.statusText;
  const line = `gh: ${base || `HTTP ${status}`} (HTTP ${status})`;
  if (httpFailure?.code === "rate-limited" && !RATE_LIMIT_RE.test(line)) {
    return `gh: API rate limit exceeded: ${base || "limit reached"} (HTTP ${status})`;
  }
  return line;
}

function toHttpRunResult<T extends GhRun>(
  req: Extract<DirectApiRequest, { kind: "rest" | "graphql" }>,
  response: Response,
  body: string,
  tookMs: number,
): T {
  const status = response.status;
  if (status === 304) {
    return makeRunResult<T>({
      code: 1,
      stdout: req.include ? formatResponseHead(response) : "",
      stderr: "gh: HTTP 304\n",
      timedOut: false,
      httpStatus: 304,
    });
  }
  const stdout = req.include ? `${formatResponseHead(response)}${body}` : body;
  if (status >= 200 && status < 300) {
    const gqlErr = req.kind === "graphql" ? graphqlErrorsLine(body) : null;
    return makeRunResult<T>({
      code: gqlErr === null ? 0 : 1,
      stdout,
      stderr: gqlErr === null ? "" : `${gqlErr}\n`,
      timedOut: false,
      httpStatus: status,
    });
  }
  return makeRunResult<T>({
    code: 1,
    stdout,
    stderr: `${formatHttpErrorLine(response, body, tookMs)}\n`,
    timedOut: false,
    httpStatus: status,
  });
}

function createAbortLifecycle(
  opts: DirectFetchOptions,
  deadlineAt: number,
): {
  controller: AbortController;
  isTimedOut: () => boolean;
  dispose: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const external = opts.signal;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external?.aborted) {
    controller.abort(external.reason);
  } else {
    external?.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1, deadlineAt - currentMs()),
  );
  let markExited: (() => void) | undefined;
  const exited = new Promise<void>((resolveExited) => {
    markExited = resolveExited;
  });
  opts.onSpawn?.({
    exited,
    stop: async () => {
      controller.abort();
      await exited;
      return true;
    },
  });
  return {
    controller,
    isTimedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
      markExited?.();
    },
  };
}

function networkFailureResult<T extends GhRun>(
  host: string,
  timedOut: boolean,
  error: unknown,
): { result: T } {
  if (timedOut) {
    return {
      result: makeRunResult<T>({
        code: 124,
        stdout: "",
        stderr: "gh: i/o timeout\n",
        timedOut: true,
      }),
    };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return {
    result: makeRunResult<T>({
      code: 1,
      stdout: "",
      stderr: `error connecting to ${host}: ${detail}\n`,
      timedOut: false,
    }),
  };
}

function timeoutRunResult<T extends GhRun>(): T {
  return makeRunResult<T>({
    code: 124,
    stdout: "",
    stderr: "gh: i/o timeout\n",
    timedOut: true,
  });
}

function unsentRun<T extends GhRun>(failure: OutboundFailure): T {
  return makeRunResult<T>({
    code: 1,
    stdout: "",
    stderr: failure.reason,
    timedOut: false,
    held: failure,
  });
}

function refusedRedirectResult<T extends GhRun>(reason: string): { result: T } {
  return {
    result: makeRunResult<T>({
      code: 1,
      stdout: "",
      stderr: `gh: ${reason} (HTTP 422)\n`,
      timedOut: false,
      httpStatus: 422,
    }),
  };
}

async function consumeResponse<T extends GhRun>(
  response: Response,
  startedAt: number,
  maxBytes: number,
): Promise<
  { response: Response; body: string; tookMs: number } | { result: T }
> {
  if (response.status === 304) {
    await response.body?.cancel().catch((err) => {
      swallow(err, "direct fetch ignores cancel error on 304 response");
    });
    return { response, body: "", tookMs: currentMs() - startedAt };
  }
  const read = await readBoundedBody(response, maxBytes);
  if (!read.ok) {
    return {
      result: makeRunResult<T>({
        code: 1,
        stdout: "",
        stderr: "gh: response exceeded max buffer\n",
        timedOut: false,
        bufferExceeded: true,
        httpStatus: response.status,
      }),
    };
  }
  return { response, body: read.text, tookMs: currentMs() - startedAt };
}

/**
 * One HTTP request. A redirect is refused rather than followed: this call is
 * admitted and recorded once (`trace.ts`), so following a hop would send a
 * second request under the first one's budget and ledger row (ADR-0021).
 * Refusing also keeps the Authorization header on the one origin
 * `buildAbsoluteRestRequest` validated. A caller that needs the redirect can
 * take the CLI path.
 */
async function sendDirectRequest<T extends GhRun>(
  req: Extract<DirectApiRequest, { kind: "rest" | "graphql" }>,
  token: string,
  opts: DirectFetchOptions,
  fetchImpl: typeof fetch,
  deadlineAt: number,
): Promise<
  { response: Response; body: string; tookMs: number } | { result: T }
> {
  const headers = buildRequestHeaders(req, token);
  const late = endedFailure(
    deadlineAt,
    opts.signal,
    "before sending the HTTP request",
  );
  if (late !== null) return { result: unsentRun<T>(late) };
  const lifecycle = createAbortLifecycle(opts, deadlineAt);
  const startedAt = currentMs();
  const maxBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const method = req.kind === "graphql" ? "POST" : "GET";
  const body = req.kind === "graphql" ? req.body : undefined;
  try {
    const stopped = endedFailure(
      deadlineAt,
      lifecycle.controller.signal,
      "before sending the HTTP request",
    );
    if (stopped !== null) return { result: unsentRun<T>(stopped) };
    const response = await fetchImpl(req.url, {
      method,
      headers,
      signal: lifecycle.controller.signal,
      redirect: "manual",
      ...(body === undefined ? {} : { body }),
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch((err) => {
        swallow(err, "direct fetch ignores cancel error on redirect response");
      });
      return refusedRedirectResult<T>(
        "redirect cannot be governed as a separate request",
      );
    }
    return await consumeResponse<T>(response, startedAt, maxBytes);
  } catch (error) {
    return networkFailureResult<T>(req.host, lifecycle.isTimedOut(), error);
  } finally {
    lifecycle.dispose();
  }
}

interface ResolvedAuth {
  token: string;
  fromEnv: boolean;
  cacheKey?: string;
}

async function executeDirectRequest<T extends GhRun>(
  parsed: Extract<DirectApiRequest, { kind: "rest" | "graphql" }>,
  auth: ResolvedAuth,
  directOpts: DirectFetchOptions,
  fetchImpl: typeof fetch,
  deadlineAt: number,
): Promise<T> {
  if (directOpts.deadlineAt === undefined && remainingSec(deadlineAt) <= 0)
    return timeoutRunResult<T>();
  const attempt = await sendDirectRequest<T>(
    parsed,
    auth.token,
    directOpts,
    fetchImpl,
    deadlineAt,
  );
  if ("result" in attempt) return attempt.result;
  // One admitted request is one request: a 401 is reported as the failure it
  // is, and the stale token is forgotten so the next governed call probes
  // again. A retry would be a second request inside the first one's budget
  // and ledger row (ADR-0021).
  if (attempt.response.status === 401 && auth.cacheKey !== undefined) {
    tokenCache.delete(auth.cacheKey);
  }
  return toHttpRunResult<T>(
    parsed,
    attempt.response,
    attempt.body,
    attempt.tookMs,
  );
}

/** Whether the call carries a `{owner}`/`{repo}` placeholder the direct path must expand. */
function hasRepoPlaceholder(args: readonly string[]): boolean {
  return args.some((arg) => arg.includes("{owner}") || arg.includes("{repo}"));
}

/** Whether a placeholder in the call needs the origin read from this invocation's Git context. */
function originNeededForPlaceholder(
  args: readonly string[],
  env: Env,
): boolean {
  return repoOfName(env.GH_REPO) === null && hasRepoPlaceholder(args);
}

/** Whether an unqualified command needs the repository from this invocation's Git context for its login scope. */
function originNeedsScope(args: readonly string[], env: Env): boolean {
  return (
    githubToken(env) === null &&
    repoOfName(env.GH_REPO) === null &&
    repoFlag(args) === null &&
    apiRepo(args) === null
  );
}

/** The CLI fallback, with only the budget the direct path has not already spent. */
function cliFallback<T extends GhRun, O extends { timeoutSec?: number }>(
  cliRun: (argv: string[], opts: O) => Promise<T>,
  argv: string[],
  opts: O,
  deadlineAt: number,
): Promise<T> {
  const directOpts = opts as DirectFetchOptions;
  const late = endedFailure(
    directOpts.deadlineAt ?? Infinity,
    directOpts.signal,
    "before starting the CLI fallback",
  );
  if (late !== null) return Promise.resolve(unsentRun<T>(late));
  const left = remainingSec(deadlineAt);
  if (left <= 0) return Promise.resolve(timeoutRunResult<T>());
  return cliRun(argv, { ...opts, timeoutSec: left } as O);
}

/**
 * The repository `{owner}`/`{repo}` expands from, or the one the stored login
 * is scoped to, when only a local Git read can say. Resolved once, before
 * parsing, asynchronously and under this call's deadline, so neither the
 * parse nor the auth probe runs a Git probe of its own.
 *
 * `undefined` when no local read is needed (an explicit repository, a token,
 * or no placeholder), `null` when one was needed and found nothing or the
 * deadline cancelled it.
 */
async function resolveOrigin(
  args: readonly string[],
  env: Env,
  opts: DirectFetchOptions,
  deadlineAt: number,
): Promise<string | null | undefined> {
  if (!originNeededForPlaceholder(args, env) && !originNeedsScope(args, env)) {
    return undefined;
  }
  if (remainingSec(deadlineAt) <= 0) return null;
  try {
    return await originRepoFresh(opts.cwd ?? process.cwd(), env, {
      deadlineAt,
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    });
  } catch (err) {
    swallow(
      err,
      "direct fetch falls back to gh CLI when origin resolution fails",
    );
    return null;
  }
}

/**
 * Wrap a `gh` CLI runner with the direct HTTP/2 read fast-path.
 * Falls back transparently to `cliRun` whenever direct fetch is disabled,
 * the invocation is not an eligible read-only `gh api` call, or no direct
 * auth token can be obtained.
 */
export function withDirectGhFetch<
  T extends GhRun,
  O extends { timeoutSec?: number },
>(
  cliRun: (argv: string[], opts: O) => Promise<T>,
  fetchImpl: typeof fetch = fetch,
): (argv: string[], opts: O) => Promise<T> {
  return async (argv, opts) => {
    const directOpts = opts as DirectFetchOptions;
    const env = directOpts.env ?? process.env;
    if (!directFetchEnabled(env)) return cliRun(argv, opts);
    // One deadline covers the origin read, parsing, the token probe and the
    // request; no later stage starts once it is spent, and the fallback gets
    // only what is left.
    const deadlineAt =
      directOpts.deadlineAt ??
      currentMs() + Math.max(1, directOpts.timeoutSec ?? 30) * 1000;

    // Classify the call before any local Git read: a mutating or unsupported
    // invocation must reach the CLI without the origin probe, whose Git read
    // could spend the whole deadline and turn a plain fall-through into a
    // timeout. Only an eligible call whose `{owner}`/`{repo}` placeholder
    // needs this invocation's Git context has to read it first.
    let parsed = parseDirectApiCall(argv, env, directOpts);
    if (parsed === null) {
      // Only an eligible call whose one missing input is the placeholder's
      // origin needs the Git read: a parse that still fails with a resolved
      // slug is ineligible for another reason (a mutation, `--jq`) and must
      // reach the CLI without waiting on a slow probe.
      const placeholderOnly =
        originNeededForPlaceholder(argv, env) &&
        parseDirectApiCall(argv, env, {
          ...directOpts,
          repoSlug: "placeholder/probe",
        }) !== null;
      if (!placeholderOnly) {
        return cliFallback(cliRun, argv, opts, deadlineAt);
      }
    }
    const origin = await resolveOrigin(argv, env, directOpts, deadlineAt);
    if (origin !== undefined) {
      parsed = parseDirectApiCall(argv, env, {
        ...directOpts,
        repoSlug: origin,
      });
    }
    if (parsed === null) return cliFallback(cliRun, argv, opts, deadlineAt);
    if (parsed.kind === "invalid-url") {
      return makeRunResult<T>({
        code: 1,
        stdout: "",
        stderr: `gh: ${parsed.reason} (HTTP 422)\n`,
        timedOut: false,
        httpStatus: 422,
      });
    }

    const auth = await resolveAuthToken(
      argv,
      env,
      directOpts,
      cliRun,
      deadlineAt,
      origin,
    );
    // The token probe spent part of this call's budget; the fallback gets
    // only what is left, and starts nothing once it is gone.
    if (auth === null) return cliFallback(cliRun, argv, opts, deadlineAt);

    return executeDirectRequest(
      parsed,
      auth,
      directOpts,
      fetchImpl,
      deadlineAt,
    );
  };
}
