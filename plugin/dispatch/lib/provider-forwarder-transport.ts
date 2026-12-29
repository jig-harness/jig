/**
 * One validated request hop upstream for the per-launch provider forwarder:
 * each attempt gets its own response-headers deadline, and a socket reset
 * before headers (`ECONNRESET`) retries a safe method on a fresh connection
 * within its bound. A reset cannot show whether the provider acted on the
 * request, and no provider idempotency contract is verified, so any other
 * method is sent once and answered as ambiguous.
 */
import { errnoCode, failureFields } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

/** How a hop is sent upstream. */
export interface Upstream {
  fetchImpl: typeof fetch;
  responseTimeoutMs: number;
}

export interface HopState {
  url: URL;
  method: string;
  headers: Headers;
  body: ArrayBuffer | undefined;
}

/** Retries of a hop whose fetch threw before response headers, on a fresh connection. */
const MAX_PRE_HEADER_RETRIES = 2;
/** Backoff before retrying a pre-header transport reset, doubled per retry. */
const PRE_HEADER_RETRY_DELAY_MS = 50;
/** The methods HTTP defines as safe to send again (RFC 9110). */
const REPLAYABLE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const TRANSIENT_RESET_MESSAGE =
  /ECONNRESET|connection reset|socket connection was closed unexpectedly/i;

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
export function transientSocketResetCode(error: unknown): string | undefined {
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

/** The failed outcome a hop brings back. */
type HopFailureCode =
  | "aborted"
  | "upstream-timeout"
  | "upstream-failed"
  | "upstream-reset";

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

/** The failed outcome for a hop attempt that returned no upstream response. */
function hopFailure(
  state: HopState,
  outcome: Exclude<HopAttempt, { kind: "response" }>,
): Outcome<Response, HopFailureCode> {
  if (outcome.kind === "aborted")
    return failed("aborted", "request aborted", outcome.cause);
  if (outcome.kind === "upstream-timeout")
    return failed(
      "upstream-timeout",
      `Jig got no response from provider host ${state.url.hostname} in time`,
      outcome.cause,
    );
  if (outcome.kind === "reset")
    log.warn(
      "provider forwarder upstream request reset before response headers",
      { host: state.url.hostname, code: outcome.code },
    );
  const unreached = `Jig could not reach provider host ${state.url.hostname}`;
  return failed(
    outcome.kind === "reset" ? "upstream-reset" : "upstream-failed",
    outcome.kind === "reset" && !REPLAYABLE_METHODS.has(state.method)
      ? `Jig lost the connection to provider host ${state.url.hostname} before a response; the provider may have processed the request, so Jig did not replay it`
      : unreached,
    outcome.cause,
  );
}

/** Send a hop upstream, retrying a safe method's pre-header socket reset within its bound. */
export async function sendHop(
  state: HopState,
  signal: AbortSignal,
  upstream: Upstream,
): Promise<Outcome<Response, HopFailureCode>> {
  for (let attempt = 0; ; attempt++) {
    const outcome = await sendHopAttempt(state, signal, upstream);
    if (outcome.kind === "response") return ok(outcome.response);
    if (
      outcome.kind === "reset" &&
      REPLAYABLE_METHODS.has(state.method) &&
      attempt < MAX_PRE_HEADER_RETRIES
    ) {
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
    return hopFailure(state, outcome);
  }
}
