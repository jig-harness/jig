/**
 * Per-launch ephemeral loopback HTTP forwarder that enforces a provider
 * account's allowed hosts across HTTP redirects (design/provider-accounts.md).
 *
 * No resident daemon or shared gateway is run: each guarded launch starts its
 * own loopback listener (`127.0.0.1:0`) inside the launch's supervisor just
 * before the stage begins and stops it as soon as the stage exits. A fresh
 * 256-bit random path prefix binds the listener to that one launch, and the
 * `Host` header must match the listener's own loopback authority.
 *
 * Every upstream request runs with `redirect: "manual"`. A 301, 302, 303, 307
 * or 308 response is never forwarded back to the harness with a `Location`
 * header: its target is checked for valid URL syntax, no userinfo, no
 * HTTPS-to-HTTP downgrade, matching effective port, and membership in the
 * account's allowed hosts. Any redirect outside those bounds is refused with
 * HTTP 502 before a request body or credential can leave for that host.
 *
 * Each upstream request has a deadline for its response headers, so a silent
 * provider cannot hold the launch. The body of a response that has started
 * may stream for as long as the stage runs.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  CODEX_NAME,
  CODEX_PROFILE_BASE_URL_ENV,
  withCodexProfileBaseUrl,
} from "../../shared/agent-harness/codex.ts";
import { errnoCode, failureFields, swallow } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { codexProfileRoutingArgProblem } from "../../skills/drive-pr/scripts/lib/codex-pass-args.ts";
import type { LaunchRecord } from "./launches.ts";
import { claudeSettingsBaseUrl } from "./provider-default-route.ts";
import {
  type Harness,
  isLoopbackHost,
  PROVIDER_PROFILE_HOSTS,
  type ProviderProtocol,
} from "./provider-environment.ts";

/** How a launch directs its harness to the per-launch loopback forwarder. */
export type RedirectGuardMode = "env" | "codex-config";

export type ForwarderErrorCode =
  | "invalid-target"
  | "missing-allowed-hosts"
  | "listen-failed";

export interface ProviderForwarder {
  /** Base URL on loopback carrying this launch's random path token. */
  readonly url: string;
  /** The 256-bit path token, held as a launch secret for stream redaction. */
  readonly token: string;
  /** Abort in-flight upstream requests and stop the loopback listener. */
  stop(): Promise<void>;
}

export interface LaunchForwarder extends ProviderForwarder {
  readonly mode: RedirectGuardMode;
}

export interface ForwarderOptions {
  upstreamBaseUrl: string;
  allowedHosts: readonly string[];
  fetchImpl?: typeof fetch;
  onRefusal?: (reason: string) => void;
  /** How long each upstream request may wait for its response headers. */
  responseTimeoutMs?: number;
}

const MAX_REDIRECT_HOPS = 5;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const IDLE_TIMEOUT_SEC = 0;
/** Long enough for a non-streamed completion, which sends headers only when done. */
const RESPONSE_TIMEOUT_MS = 10 * 60 * 1000;
/** Retries of a hop whose fetch threw before response headers, on a fresh connection. */
const MAX_PRE_HEADER_RETRIES = 2;
/** Backoff before retrying a pre-header transport reset, doubled per retry. */
const PRE_HEADER_RETRY_DELAY_MS = 50;
const TRANSIENT_RESET_MESSAGE =
  /ECONNRESET|connection reset|socket connection was closed unexpectedly/i;
const STREAM_RESET_ABORT =
  "Jig aborted the provider response stream after an upstream transport reset";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const REFUSED_METHODS = new Set(["CONNECT", "TRACE"]);
const HOP_BY_HOP_REQUEST = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);
const HOP_BY_HOP_RESPONSE = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);
const DROP_ON_BODY_REMOVAL = [
  "content-type",
  "content-encoding",
  "content-language",
  "content-location",
] as const;

type GuardSupportCheck = (
  harness: Harness,
  protocol?: ProviderProtocol,
) => boolean;

let guardSupportOverride: GuardSupportCheck | null = null;

/** Test seam to exercise unguarded harness/protocol combinations; returns a restore function. */
export function setRedirectGuardSupport(
  override: GuardSupportCheck | null,
): () => void {
  const before = guardSupportOverride;
  guardSupportOverride = override;
  return () => {
    guardSupportOverride = before;
  };
}

const PROTOCOL_GUARD_MODE: Readonly<
  Record<ProviderProtocol, { harness: Harness; mode: RedirectGuardMode }>
> = {
  "anthropic-messages": { harness: "claude-code", mode: "env" },
  "openai-responses": { harness: CODEX_NAME, mode: "codex-config" },
};

const BUILTIN_GUARD_MODE: Readonly<Record<Harness, RedirectGuardMode | null>> =
  {
    "claude-code": "env",
    opencode: "env",
    [CODEX_NAME]: null,
  };

/** How Jig routes `(harness, protocol)` through the per-launch forwarder, or `null` when that route has no HTTP redirect-guarded path. */
function redirectGuardMode(
  harness: Harness,
  protocol?: ProviderProtocol,
): RedirectGuardMode | null {
  if (guardSupportOverride !== null && !guardSupportOverride(harness, protocol))
    return null;
  if (protocol === undefined) return BUILTIN_GUARD_MODE[harness] ?? null;
  const entry = PROTOCOL_GUARD_MODE[protocol];
  return entry?.harness === harness ? entry.mode : null;
}

/** Whether `(harness, protocol)` has a redirect-guarded request path Jig enforces per launch. */
export function hasRedirectGuard(
  harness: Harness,
  protocol?: ProviderProtocol,
): boolean {
  return redirectGuardMode(harness, protocol) !== null;
}

function jsonError(
  status: number,
  type: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ status, error: { type, message } }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function redirectRefused(
  reason: string,
  onRefusal?: (reason: string) => void,
  cause?: unknown,
): Response {
  if (cause !== undefined) swallow(cause, reason);
  onRefusal?.(reason);
  return jsonError(502, "jig_redirect_refused", reason, {
    "x-should-retry": "false",
  });
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  void body
    ?.cancel()
    .catch((error) =>
      swallow(error, "upstream response body could not be canceled"),
    );
}

function tokenMatches(candidate: string, expected: Buffer): boolean {
  const actual = Buffer.from(candidate, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Effective TCP port of an HTTP(S) URL so `http:` (80) and `https:` (443) default ports never alias. */
function effectivePort(url: URL): string {
  if (url.port !== "") return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

/** Join the incoming suffix after `/<token>` onto the upstream base URL without losing base path segments. */
function buildUpstreamUrl(base: URL, suffix: string, search: string): URL {
  const next = new URL(base.href);
  if (suffix !== "" && suffix !== "/") {
    const basePath = base.pathname.endsWith("/")
      ? base.pathname.slice(0, -1)
      : base.pathname;
    const rel = suffix.startsWith("/") ? suffix : `/${suffix}`;
    next.pathname = `${basePath}${rel}`;
  } else if (suffix === "/" && !base.pathname.endsWith("/")) {
    next.pathname = `${base.pathname}/`;
  }
  next.search = search;
  return next;
}

/** Copy headers while removing RFC 9110 hop-by-hop headers and any names listed in `Connection`. */
function filterHeaders(source: Headers, drop: ReadonlySet<string>): Headers {
  const out = new Headers();
  const connectionNames = new Set(
    (source.get("connection") ?? "")
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part !== ""),
  );
  source.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!drop.has(lower) && !connectionNames.has(lower))
      out.append(name, value);
  });
  return out;
}

function isSupportedUpstreamScheme(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && isLoopbackHost(host))
  );
}

function redirectPolicyRefusal(
  currentUrl: URL,
  baseUrl: URL,
  target: URL,
  allowedHosts: ReadonlySet<string>,
): string | null {
  if (target.username !== "" || target.password !== "")
    return "Jig refused a provider redirect carrying credentials in its URL";
  const host = target.hostname.toLowerCase();
  if (currentUrl.protocol === "https:" && target.protocol !== "https:")
    return `Jig refused a provider redirect downgrading HTTPS to ${target.protocol} (${host})`;
  if (!isSupportedUpstreamScheme(target))
    return `Jig refused a provider redirect to unsupported scheme ${target.protocol}`;
  if (!allowedHosts.has(host))
    return `Jig refused a provider redirect to ${host}, which is outside the account's allowed hosts`;
  if (effectivePort(target) !== effectivePort(baseUrl))
    return `Jig refused a provider redirect to ${host} on port ${effectivePort(target) || "default"}, which differs from the pinned endpoint port`;
  return null;
}

/** Validate a redirect `Location` against the current URL, base port, and account's allowed hosts. */
function validateRedirectTarget(
  currentUrl: URL,
  baseUrl: URL,
  location: string | null,
  allowedHosts: ReadonlySet<string>,
): Outcome<URL, "redirect-refused"> {
  if (location === null || location.trim() === "")
    return failed(
      "redirect-refused",
      "Jig refused a provider redirect with no Location header",
    );
  const parsed = attempt("redirect-refused", "invalid redirect URL", () => {
    return new URL(location, currentUrl);
  });
  if (!parsed.ok)
    return failed(
      "redirect-refused",
      "Jig refused a provider redirect with an unreadable Location URL",
      parsed.failure.cause,
    );
  const refusal = redirectPolicyRefusal(
    currentUrl,
    baseUrl,
    parsed.value,
    allowedHosts,
  );
  return refusal === null
    ? ok(parsed.value)
    : failed("redirect-refused", refusal);
}

/** How a hop is sent upstream. */
interface Upstream {
  fetchImpl: typeof fetch;
  responseTimeoutMs: number;
}

interface HopState {
  url: URL;
  method: string;
  headers: Headers;
  body: ArrayBuffer | undefined;
}

async function readIncomingBody(
  req: Request,
  method: string,
): Promise<Outcome<ArrayBuffer | undefined, "body-read-failed">> {
  if (method === "GET" || method === "HEAD" || req.body === null)
    return ok(undefined);
  try {
    return ok(await req.arrayBuffer());
  } catch (error) {
    log.warn("provider forwarder could not read incoming request body", {
      ...failureFields(error),
    });
    return failed("body-read-failed", "Failed to read request body", error);
  }
}

const MAX_CAUSE_STEPS = 8;

function errorCode(error: unknown): string | undefined {
  const code = errnoCode(error);
  return code !== undefined && /^[A-Z0-9_]+$/i.test(code) ? code : undefined;
}

function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : undefined;
}

function errorCause(error: unknown): unknown {
  return typeof error === "object" && error !== null
    ? (error as { cause?: unknown }).cause
    : undefined;
}

function seenCause(seen: Set<unknown>, at: unknown): boolean {
  if (typeof at !== "object" || at === null) return true;
  if (seen.has(at)) return false;
  seen.add(at);
  return true;
}

/** The normalized reset code in `error`'s cause chain, when that chain proves one. */
function transientSocketResetCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let at: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_STEPS; depth++) {
    if (!seenCause(seen, at)) break;
    const code = errorCode(at);
    if (code === "ECONNRESET") return code;
    const message = errorMessage(at);
    // A concrete non-reset errno outranks incidental wording in its message.
    if (
      code === undefined &&
      message !== undefined &&
      TRANSIENT_RESET_MESSAGE.test(message)
    )
      return "ECONNRESET";
    at = errorCause(at);
  }
  return undefined;
}

/** Wait `ms` between retries, ending as soon as `signal` aborts. */
function waitBeforeRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

type HopAttempt =
  | { kind: "response"; response: Response }
  | { kind: "aborted"; cause: unknown }
  | { kind: "upstream-timeout"; cause: unknown }
  | { kind: "reset"; cause: unknown; code: string }
  | { kind: "upstream-failed"; cause: unknown };

async function sendHopAttempt(
  state: HopState,
  signal: AbortSignal,
  upstream: Upstream,
): Promise<HopAttempt> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), upstream.responseTimeoutMs);
  try {
    const response = await upstream.fetchImpl(state.url.href, {
      method: state.method,
      headers: state.headers,
      ...(state.body === undefined ? {} : { body: state.body }),
      redirect: "manual",
      signal: AbortSignal.any([signal, deadline.signal]),
    });
    return { kind: "response", response };
  } catch (error) {
    if (signal.aborted) return { kind: "aborted", cause: error };
    if (deadline.signal.aborted)
      return { kind: "upstream-timeout", cause: error };
    const resetCode = transientSocketResetCode(error);
    if (resetCode !== undefined)
      return {
        kind: "reset",
        cause: error,
        code: resetCode,
      };
    log.warn("provider forwarder upstream request failed", {
      host: state.url.hostname,
      ...failureFields(error),
    });
    return { kind: "upstream-failed", cause: error };
  } finally {
    // Only the wait for headers is bounded; the body may stream on.
    clearTimeout(timer);
  }
}

async function sendHop(
  state: HopState,
  signal: AbortSignal,
  upstream: Upstream,
): Promise<
  Outcome<Response, "aborted" | "upstream-timeout" | "upstream-failed">
> {
  for (let attempt = 0; ; attempt++) {
    const outcome = await sendHopAttempt(state, signal, upstream);
    if (outcome.kind === "response") return ok(outcome.response);
    if (outcome.kind === "aborted")
      return failed("aborted", "request aborted", outcome.cause);
    if (outcome.kind === "upstream-timeout")
      return failed(
        "upstream-timeout",
        `Jig got no response from provider host ${state.url.hostname} in time`,
        outcome.cause,
      );
    if (outcome.kind === "reset" && attempt < MAX_PRE_HEADER_RETRIES) {
      log.debug(
        "provider forwarder retrying a transport reset before headers",
        {
          host: state.url.hostname,
          code: outcome.code,
          attempt: attempt + 1,
        },
      );
      await waitBeforeRetry(PRE_HEADER_RETRY_DELAY_MS * 2 ** attempt, signal);
      if (signal.aborted)
        return failed("aborted", "request aborted", outcome.cause);
      continue;
    }
    if (outcome.kind === "reset")
      log.warn(
        "provider forwarder upstream request reset before response headers",
        { host: state.url.hostname, code: outcome.code },
      );
    return failed(
      "upstream-failed",
      `Jig could not reach provider host ${state.url.hostname}`,
      outcome.cause,
    );
  }
}

/** Forward an upstream body while turning a mid-stream reset into a clean downstream abort. */
function guardedUpstreamBody(
  body: ReadableStream<Uint8Array>,
  host: string,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  const failStream = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    error: unknown,
  ): void => {
    if (finished) return;
    finished = true;
    log.warn("provider forwarder upstream response stream failed", {
      host,
      code: transientSocketResetCode(error) ?? "STREAM_ERROR",
    });
    // `reader.read()` already rejected: canceling can reject with the same
    // upstream error, which would leak it through debug diagnostics.
    try {
      controller.error(new Error(STREAM_RESET_ABORT));
    } catch (controllerError) {
      swallow(controllerError, "upstream response stream was already settled");
    }
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (finished) return;
        try {
          const chunk = await reader.read();
          if (finished) return;
          if (chunk.done) {
            finished = true;
            try {
              controller.close();
            } catch (error) {
              swallow(error, "upstream response stream was already settled");
            }
            return;
          }
          try {
            controller.enqueue(chunk.value);
          } catch (error) {
            finished = true;
            swallow(error, "downstream canceled the upstream response stream");
            void reader
              .cancel()
              .catch((cancelError) =>
                swallow(
                  cancelError,
                  "upstream response body could not be canceled",
                ),
              );
          }
        } catch (error) {
          failStream(controller, error);
        }
      },
      cancel(reason) {
        finished = true;
        try {
          return reader.cancel(reason).catch((error) => {
            swallow(error, "upstream response body could not be canceled");
          });
        } catch (error) {
          swallow(error, "upstream response body could not be canceled");
          return Promise.resolve();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

function finalizeUpstreamResponse(
  res: Response,
  method: string,
  host: string,
  onRefusal?: (reason: string) => void,
): Response {
  if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
    cancelBody(res.body);
    return redirectRefused(
      `Jig refused an unexpected HTTP ${res.status} provider redirect`,
      onRefusal,
    );
  }
  const headers = filterHeaders(res.headers, HOP_BY_HOP_RESPONSE);
  const dropBody = NULL_BODY_STATUSES.has(res.status) || method === "HEAD";
  if (dropBody) cancelBody(res.body);
  const body =
    dropBody || res.body === null ? null : guardedUpstreamBody(res.body, host);
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function advanceRedirectState(
  state: HopState,
  status: number,
  target: URL,
): HopState {
  const toGet =
    (status === 303 && state.method !== "GET" && state.method !== "HEAD") ||
    ((status === 301 || status === 302) && state.method === "POST");
  if (!toGet) return { ...state, url: target };
  const headers = new Headers(state.headers);
  for (const name of DROP_ON_BODY_REMOVAL) headers.delete(name);
  return { url: target, method: "GET", headers, body: undefined };
}

/** The answer for a hop that brought back no upstream response. */
function unsentResponse(failure: { code: string; reason: string }): Response {
  if (failure.code === "aborted") return new Response(null, { status: 499 });
  const status = failure.code === "upstream-timeout" ? 504 : 502;
  return jsonError(status, "jig_upstream_error", failure.reason);
}

/** Forward one validated request upstream, checking every redirect hop against `allowedHosts`. */
async function forwardRequest(
  req: Request,
  initialUrl: URL,
  baseUrl: URL,
  allowedHosts: ReadonlySet<string>,
  upstream: Upstream,
  shutdown: AbortSignal,
  onRefusal?: (reason: string) => void,
): Promise<Response> {
  const method = req.method.toUpperCase();
  const body = await readIncomingBody(req, method);
  if (!body.ok)
    return jsonError(400, "invalid_request_error", body.failure.reason);
  const signal = AbortSignal.any([req.signal, shutdown]);
  let state: HopState = {
    url: initialUrl,
    method,
    headers: filterHeaders(req.headers, HOP_BY_HOP_REQUEST),
    body: body.value,
  };

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const sent = await sendHop(state, signal, upstream);
    if (!sent.ok) return unsentResponse(sent.failure);
    const res = sent.value;
    if (!REDIRECT_STATUSES.has(res.status))
      return finalizeUpstreamResponse(
        res,
        state.method,
        state.url.hostname,
        onRefusal,
      );
    cancelBody(res.body);
    const checked = validateRedirectTarget(
      state.url,
      baseUrl,
      res.headers.get("location"),
      allowedHosts,
    );
    if (!checked.ok)
      return redirectRefused(
        checked.failure.reason,
        onRefusal,
        checked.failure.cause,
      );
    if (hop >= MAX_REDIRECT_HOPS) break;
    state = advanceRedirectState(state, res.status, checked.value);
  }
  return redirectRefused(
    `Jig refused a provider redirect chain exceeding ${MAX_REDIRECT_HOPS} hops`,
    onRefusal,
  );
}

interface RequestGateContext {
  expectedHost: () => string;
  tokenBuf: Buffer;
  baseUrl: URL;
  allowedSet: ReadonlySet<string>;
}

function refuseRequestHeaders(
  req: Request,
  expectedHost: string,
): Response | null {
  if ((req.headers.get("host") ?? "").toLowerCase() !== expectedHost)
    return jsonError(403, "jig_forbidden", "Refused foreign Host header");
  if (req.headers.get("upgrade") !== null)
    return jsonError(
      426,
      "jig_upgrade_refused",
      "Protocol upgrades are not forwarded by Jig's provider guard",
    );
  if (REFUSED_METHODS.has(req.method.toUpperCase()))
    return jsonError(
      405,
      "jig_method_not_allowed",
      `HTTP ${req.method} is not forwarded by Jig's provider guard`,
    );
  return null;
}

/** Validate local authority, method, token and path confinement before forwarding upstream. */
function authorizeIncomingRequest(
  req: Request,
  ctx: RequestGateContext,
): { ok: true; upstreamUrl: URL } | { ok: false; response: Response } {
  const headerRefusal = refuseRequestHeaders(req, ctx.expectedHost());
  if (headerRefusal !== null) return { ok: false, response: headerRefusal };
  const parsed = attempt("invalid-request-url", "parse request URL", () => {
    return new URL(req.url);
  });
  if (!parsed.ok)
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request_error",
        "Malformed request URL",
      ),
    };
  const match = /^\/([0-9a-f]{64})(\/.*)?$/.exec(parsed.value.pathname);
  if (match === null || !tokenMatches(match[1] ?? "", ctx.tokenBuf))
    return {
      ok: false,
      response: jsonError(403, "jig_forbidden", "Invalid forwarder token"),
    };
  const upstreamUrl = buildUpstreamUrl(
    ctx.baseUrl,
    match[2] ?? "",
    parsed.value.search,
  );
  if (
    upstreamUrl.origin !== ctx.baseUrl.origin ||
    !ctx.allowedSet.has(upstreamUrl.hostname.toLowerCase())
  )
    return {
      ok: false,
      response: jsonError(
        403,
        "jig_forbidden",
        "Upstream path escaped the pinned origin",
      ),
    };
  return { ok: true, upstreamUrl };
}

function validateForwarderOptions(
  options: ForwarderOptions,
): Outcome<
  { baseUrl: URL; allowedSet: ReadonlySet<string> },
  ForwarderErrorCode
> {
  const allowed = [
    ...new Set(
      options.allowedHosts
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host !== ""),
    ),
  ];
  if (allowed.length === 0)
    return failed(
      "missing-allowed-hosts",
      "the provider launch has no allowed hosts for redirect enforcement",
    );
  const allowedSet = new Set(allowed);
  const parsedBase = attempt(
    "invalid-target" as const,
    "invalid provider base URL",
    () => new URL(options.upstreamBaseUrl),
  );
  if (!parsedBase.ok)
    return failed(
      "invalid-target",
      "the provider launch base URL cannot be parsed for redirect enforcement",
      parsedBase.failure.cause,
    );
  const baseUrl = parsedBase.value;
  if (baseUrl.username !== "" || baseUrl.password !== "")
    return failed(
      "invalid-target",
      "the provider launch base URL must carry no credentials",
    );
  if (!isSupportedUpstreamScheme(baseUrl))
    return failed(
      "invalid-target",
      "the provider launch base URL must use https:// (or http:// on loopback)",
    );
  if (!allowedSet.has(baseUrl.hostname.toLowerCase()))
    return failed(
      "invalid-target",
      `the provider base URL host ${baseUrl.hostname} is not in the account's allowed hosts`,
    );
  return ok({ baseUrl, allowedSet });
}

/** Start an ephemeral per-launch loopback forwarder pinned to `options.upstreamBaseUrl` and `options.allowedHosts`. */
export function startProviderForwarder(
  options: ForwarderOptions,
): Outcome<ProviderForwarder, ForwarderErrorCode> {
  const checked = validateForwarderOptions(options);
  if (!checked.ok) return checked;
  const { baseUrl, allowedSet } = checked.value;
  const token = randomBytes(32).toString("hex");
  const tokenBuf = Buffer.from(token, "utf8");
  const upstream: Upstream = {
    fetchImpl: options.fetchImpl ?? fetch,
    responseTimeoutMs: options.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS,
  };
  const shutdown = new AbortController();
  let expectedHost = "";
  const gate: RequestGateContext = {
    expectedHost: () => expectedHost,
    tokenBuf,
    baseUrl,
    allowedSet,
  };

  const served = attempt(
    "listen-failed" as const,
    "start loopback forwarder",
    () =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: IDLE_TIMEOUT_SEC,
        maxRequestBodySize: MAX_BODY_BYTES,
        fetch: (req) => {
          const auth = authorizeIncomingRequest(req, gate);
          if (!auth.ok) return auth.response;
          return forwardRequest(
            req,
            auth.upstreamUrl,
            baseUrl,
            allowedSet,
            upstream,
            shutdown.signal,
            options.onRefusal,
          );
        },
      }),
  );
  if (!served.ok)
    return failed(
      "listen-failed",
      `could not start the per-launch provider forwarder: ${served.failure.reason}`,
      served.failure.cause,
    );
  const server = served.value;
  expectedHost = `127.0.0.1:${server.port}`;
  return ok({
    url: `http://127.0.0.1:${server.port}/${token}`,
    token,
    stop: async () => {
      shutdown.abort();
      try {
        await server.stop(true);
      } catch (error) {
        swallow(
          error,
          "the per-launch provider forwarder could not be stopped",
        );
      }
    },
  });
}

/** Default upstream endpoint for a built-in route whose `baseUrl` is omitted. */
const DEFAULT_UPSTREAM_URL: Partial<Record<Harness, Record<string, string>>> = {
  "claude-code": { anthropic: "https://api.anthropic.com" },
};

/** Resolve the allowed hosts for a launch record, failing closed for compatible profiles that lack them. */
function launchAllowedHosts(
  provider: NonNullable<LaunchRecord["provider"]>,
  upstreamBaseUrl: string,
): Outcome<readonly string[], ForwarderErrorCode> {
  if (provider.allowedHosts !== undefined && provider.allowedHosts.length > 0)
    return ok(provider.allowedHosts);
  if (provider.protocol !== undefined)
    return failed(
      "missing-allowed-hosts",
      `compatible profile ${provider.provider} launch record carries no allowed hosts`,
    );
  const builtIn = Object.hasOwn(PROVIDER_PROFILE_HOSTS, provider.provider)
    ? (PROVIDER_PROFILE_HOSTS[provider.provider] ?? [])
    : [];
  const parsed = attempt("invalid-target" as const, "parse base URL", () =>
    new URL(upstreamBaseUrl).hostname.toLowerCase(),
  );
  if (!parsed.ok)
    return failed(
      "invalid-target",
      "provider base URL cannot be parsed",
      parsed.failure.cause,
    );
  return ok([...new Set([...builtIn, parsed.value])]);
}

/** Resolve the upstream base URL for a guarded launch, failing closed on unreadable or bypassing Claude settings. */
function resolveGuardedUpstream(
  record: Pick<LaunchRecord, "configDir" | "codexPassArgs">,
  provider: NonNullable<LaunchRecord["provider"]>,
): Outcome<string | null, ForwarderErrorCode> {
  if (provider.protocol === "openai-responses") {
    const argProblem = codexProfileRoutingArgProblem(
      record.codexPassArgs ?? [],
    );
    if (argProblem !== undefined)
      return failed("invalid-target", `drive.codex_pass_args ${argProblem}`);
  }
  if (provider.harness === "claude-code") {
    const settingsOverride = claudeSettingsBaseUrl(record.configDir);
    if (!settingsOverride.ok)
      return failed(
        "invalid-target",
        settingsOverride.failure.reason,
        settingsOverride.failure.cause,
      );
    if (settingsOverride.value)
      return provider.baseUrl === null
        ? ok(null)
        : failed(
            "invalid-target",
            "settings.json env.ANTHROPIC_BASE_URL overrides Jig's redirect-refusing forwarder",
          );
  }
  const upstream =
    provider.baseUrl ??
    DEFAULT_UPSTREAM_URL[provider.harness]?.[provider.provider] ??
    null;
  return upstream === null
    ? failed(
        "invalid-target",
        `${provider.provider} on ${provider.harness} has no base URL for redirect enforcement`,
      )
    : ok(upstream);
}

/** Start the per-launch forwarder for `record` when its route is redirect-guarded, else `ok(null)`. */
export function startLaunchForwarder(
  record: Pick<LaunchRecord, "configDir" | "provider" | "codexPassArgs">,
  onRefusal: (reason: string) => void = (reason) =>
    console.error(`jig dispatch run: ${reason}`),
): Outcome<LaunchForwarder | null, ForwarderErrorCode> {
  const provider = record.provider;
  if (provider === undefined) return ok(null);
  const mode = redirectGuardMode(provider.harness, provider.protocol);
  if (mode === null)
    return provider.protocol !== undefined
      ? failed(
          "invalid-target",
          `${provider.harness} has no redirect-guarded request path for ${provider.protocol}`,
        )
      : ok(null);
  const upstream = resolveGuardedUpstream(record, provider);
  if (!upstream.ok) return upstream;
  if (upstream.value === null) return ok(null);
  const allowed = launchAllowedHosts(provider, upstream.value);
  if (!allowed.ok) return allowed;
  const started = startProviderForwarder({
    upstreamBaseUrl: upstream.value,
    allowedHosts: allowed.value,
    onRefusal,
  });
  return started.ok ? ok({ ...started.value, mode }) : started;
}

/** Apply a launch forwarder to a stage's argv and environment, keeping drive CLI args free of the ephemeral token. */
export function applyLaunchForwarder(
  argv: string[],
  env: Record<string, string>,
  forwarder: LaunchForwarder | null,
  drive: boolean,
): { argv: string[]; env: Record<string, string> } {
  if (forwarder === null) return { argv, env };
  const nextEnv = withLoopbackNoProxy({
    ...env,
    ...(forwarder.mode === "codex-config" && drive
      ? { [CODEX_PROFILE_BASE_URL_ENV]: forwarder.url }
      : {}),
  });
  const nextArgv =
    forwarder.mode === "codex-config" && !drive
      ? withCodexProfileBaseUrl(argv, forwarder.url)
      : argv;
  return { argv: nextArgv, env: nextEnv };
}

/** Ensure loopback forwarder requests bypass any host HTTP(S) proxy settings. */
function withLoopbackNoProxy(
  env: Record<string, string>,
): Record<string, string> {
  const existing = env.NO_PROXY || env.no_proxy || "";
  const entries = existing
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (!entries.includes("127.0.0.1")) entries.push("127.0.0.1");
  const joined = entries.join(",");
  env.NO_PROXY = joined;
  if (env.no_proxy !== undefined) env.no_proxy = joined;
  return env;
}
