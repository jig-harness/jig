/**
 * What a Jira request or answer is, and the failure classes Jira's answers
 * mean. Pure: no file, home-directory, process or environment access.
 */

import type { RetryAfter } from "../../../../../../../plugin/shared/tracker/unavailable.ts";
import {
  answerClass,
  type FailureClass,
  OutboundError,
  retryAfterMs,
  statusClass,
} from "../../../../../../../plugin/shared/outbound/failure.ts";
import { dropped } from "../../../../../../../plugin/shared/dropped.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";

const FALLBACK_LIMIT_MS = 15 * 60_000;

/** How to repair an absent or refused Jira credential. */
export const JIRA_CREDENTIAL_HELP =
  "Check JIRA_BEARER_TOKEN or JIRA_TOKEN_COMMAND, or JIRA_EMAIL and JIRA_API_TOKEN. Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens and ensure the account or token has access to the Jira site.";

/**
 * The scopes a scoped or OAuth token needs to read the account it acts as
 * (`myself`), which the adapter does before any issue or search read.
 */
const JIRA_ACCOUNT_SCOPE_HELP =
  "A scoped API token or an OAuth access token also needs the classic read:jira-user scope, or all of the granular read:application-role:jira, read:group:jira, read:user:jira and read:avatar:jira scopes, to read the account it acts as.";

export const JIRA_TIMEOUT_MS = 30_000;

/** The page size a listing asks for unless its call names another. */
export const PAGE = 100;

export interface JiraRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Under `/rest/api/3/`, without a leading slash: `issue/ENG-1`. */
  path: string;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  /** A read-only POST, such as search/jql; GETs are reads by definition. */
  idempotent?: boolean;
  /** A probe's single search, charged in estimated Jira points. */
  probe?: true;
  /** A multipart form sent instead of `body`: a file upload, which Jira takes only with its no-check header. */
  form?: FormData;
  /** Resolve to the answer's body as bytes rather than JSON: a file's content. */
  bytes?: boolean;
}

/**
 * One REST request; resolves to the response's JSON body, `null` when it has
 * none. An aborted `signal` ends the request in flight and refuses to start
 * one.
 */
export type JiraTransport = (
  request: JiraRequest,
  signal?: AbortSignal,
) => Promise<unknown>;

/**
 * Jira answered with an error, or could not be asked. Its `code` is the
 * failure class, read from `status` when none is given (`invalid` with
 * neither). `notFound` is a `not-found` answer; `unavailable` a class that
 * clears by waiting (no answer, a rate limit, a server fault), which a
 * caller may report as "try later". `errorMessages` and `errors` are Jira's
 * own error body, also carried in the message.
 */
export class JiraApiError extends OutboundError implements RetryAfter {
  override name = "JiraApiError";
  // Declared fields, not parameter properties: the repository's TypeScript
  // settings allow erasable syntax only.
  readonly status: number | null;
  readonly errorMessages: string[];
  readonly errors: Record<string, string>;
  constructor(
    message: string,
    opts: {
      status?: number | null;
      code?: FailureClass;
      /** The request left and no usable answer came back, so a write may have landed. */
      sent?: boolean;
      until?: number | null;
      retryAfterMs?: number | null;
      errorMessages?: string[];
      errors?: Record<string, string>;
    } = {},
  ) {
    const status = opts.status ?? null;
    super(
      opts.code ?? (status === null ? null : statusClass(status)) ?? "invalid",
      message,
      opts,
    );
    this.status = status;
    this.errorMessages = opts.errorMessages ?? [];
    this.errors = opts.errors ?? {};
  }
  get notFound(): boolean {
    return this.code === "not-found";
  }
  get unavailable(): boolean {
    return this.clearsByWaiting;
  }
  /** The request left and no usable answer came back, so a write may have landed. */
  get answerLost(): boolean {
    return this.sent;
  }
  get retryAfterSec(): number | null {
    return this.retryAfterMs === null ? null : this.retryAfterMs / 1000;
  }
}

/**
 * Has the caller cancelled? A function, not an inline test, so a check after
 * an `await` is not narrowed away by the one before it.
 */
export function cancelled(
  signal: AbortSignal | undefined,
): signal is AbortSignal {
  return signal?.aborted === true;
}

/** `sent`: the request had been dispatched, so a write may have landed. */
export function abortedError(signal: AbortSignal, sent = false): JiraApiError {
  const reason: unknown = signal.reason;
  return new JiraApiError(
    `Jira request cancelled: ${reason instanceof Error ? reason.message : String(reason)}`,
    { code: "unreachable", ...(sent ? { sent: true } : {}) },
  );
}

/** Jira's error body: `{errorMessages: string[], errors: {field: message}}`. */
function errorBody(body: unknown): {
  errorMessages: string[];
  errors: Record<string, string>;
} {
  if (!isRecord(body)) return { errorMessages: [], errors: {} };
  const errorMessages = Array.isArray(body.errorMessages)
    ? body.errorMessages.filter((m): m is string => typeof m === "string")
    : [];
  const errors: Record<string, string> = {};
  if (isRecord(body.errors))
    for (const [k, v] of Object.entries(body.errors))
      if (typeof v === "string") errors[k] = v;
  return { errorMessages, errors };
}

function parsedOrNull(text: string): unknown {
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    dropped(err, "an error response's body is not JSON; its status says why");
    return null;
  }
}

/** The longest a `Retry-After` may limit a credential; a larger ask is not believed. */
const MAX_LIMIT_MS = 24 * 3_600_000;

/** When a 429 limits the credential until: the header's wait, bounded, else the fallback. */
export function limitedUntil(now: number, headers: Headers): number {
  const wait = retryAfterMs(headers, () => now);
  const ms = wait === null ? FALLBACK_LIMIT_MS : wait;
  return now + (ms > MAX_LIMIT_MS ? FALLBACK_LIMIT_MS : ms);
}

/** What an error status means, with Jira's own words and credential recovery guidance when refused. */
export function httpFailure(
  status: number,
  headers: Headers,
  text: string,
  what: string,
  tookMs = 0,
): JiraApiError {
  const { errorMessages, errors } = errorBody(parsedOrNull(text));
  const said = [
    ...errorMessages,
    ...Object.entries(errors).map(([k, v]) => `${k}: ${v}`),
  ].join("; ");
  const message = `Jira API HTTP ${status} on ${what}: ${said === "" ? text.slice(0, 300) : said}`;
  const refused = status === 401 || status === 403;
  // Atlassian's gateway says only "scope does not match" when a token lacks
  // a scope; a dead or invalid token is refused without those words, even on
  // the profile read every client sends first. The account scopes are the
  // ones that read answers for: another request refused this way lacks a
  // scope of its own, which this hint would misname.
  const scopes =
    refused &&
    what === "GET myself" &&
    /scope does not match/i.test(`${said} ${text}`);
  return new JiraApiError(
    refused
      ? `${message}; ${JIRA_CREDENTIAL_HELP}${scopes ? ` ${JIRA_ACCOUNT_SCOPE_HELP}` : ""}`
      : message,
    {
      status,
      code: answerClass(status, tookMs) ?? "invalid",
      ...(status === 429 ? { until: limitedUntil(currentMs(), headers) } : {}),
      retryAfterMs: retryAfterMs(headers),
      errorMessages,
      errors,
    },
  );
}
