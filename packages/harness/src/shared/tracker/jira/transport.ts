/**
 * Jira Cloud's REST API (version 3), for the Jira tracker adapter.
 *
 * Every request goes to `<base>/rest/api/3/<path>` over HTTPS, where the
 * base is the site, or the Atlassian API gateway's address for it
 * (`issue_tracker.jira.api_base`); it carries the header the credential in
 * the environment gives (`credential.ts`), never follows a redirect, and is
 * bounded by `JIRA_TIMEOUT_MS`. A 401 is answered by sending the request
 * once more, with a renewed header, when the credential can be renewed.
 * Tests of the adapter pass a fake transport.
 *
 * Jira's token pages (`nextPageToken`, `isLast`) read a JQL search to its
 * end; the site's offset pages (`startAt`, `maxResults`, then `isLast` or
 * `total`) are in `offset-pages.ts`. An item repeated across pages, or a
 * page that says nothing about whether it is the last, fails the read: the
 * list moved under it, and a shorter population is never presented as whole.
 *
 * A failure is a `JiraApiError` whose code is its failure class
 * (`shared/outbound/failure.ts`), read here from the answer's status: a
 * refused credential is `unauthorized`, a 404 `not-found`, a 429
 * `rate-limited` until its `Retry-After`, a 5xx `server-fault`, no answer
 * `unreachable` (with `sent` when the request left), anything else Jira
 * refused `invalid`. A read (a GET, or a POST its builder marks
 * idempotent) that met `unreachable` or `server-fault` is sent once more
 * inside the call's deadline (`shared/outbound/retry.ts`); a write never is.
 */

import {
  answerClass,
  type OutboundFailure,
  outboundFailure,
  retryAfterMs,
} from "../../../../../../plugin/shared/outbound/failure.ts";
import { guarded } from "../../../../../../plugin/shared/outbound/hold.ts";
import { publicationRefusal } from "../../../../../../plugin/shared/outbound/publication.ts";
import { restOperation } from "../../../../../../plugin/shared/outbound/gh-ledger.ts";
import {
  recordAttempt,
  type Attempt,
} from "../../../../../../plugin/shared/outbound/record-attempt.ts";
import {
  discardBody,
  retryRead,
} from "../../../../../../plugin/shared/outbound/retry.ts";
import {
  type BudgetGovernor,
  defaultGovernor,
  TrackerRateLimited,
} from "../../../../../../plugin/shared/outbound/budget.ts";
import type { Outcome } from "../../../../../../plugin/shared/outcome.ts";
import {
  type CredentialCode,
  type JiraAuthorization,
  type JiraLease,
  type JiraCredential,
  jiraAuthorization,
  resolveJiraCredential,
} from "./credential.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";
import {
  abortedError,
  cancelled,
  httpFailure,
  JIRA_CREDENTIAL_HELP,
  JIRA_TIMEOUT_MS,
  JiraApiError,
  type JiraRequest,
  type JiraTransport,
  limitedUntil,
} from "./core/error.ts";

export {
  abortedError,
  httpFailure,
  JIRA_CREDENTIAL_HELP,
  JIRA_TIMEOUT_MS,
  JiraApiError,
  PAGE,
  type JiraRequest,
  type JiraTransport,
} from "./core/error.ts";
export { approximateCount, searchPages } from "./core/pages.ts";
import {
  admitJira,
  holdJiraQuota,
  jiraBudgetKeys,
  jiraProbePoints,
  observeJiraQuota,
} from "./quota.ts";

/** The address of a request, its query encoded. */
function requestUrl(base: string, request: JiraRequest): string {
  const url = new URL(`${base}/rest/api/3/${request.path}`);
  for (const [k, v] of Object.entries(request.query ?? {}))
    url.searchParams.set(k, String(v));
  return url.toString();
}

/** The `fetch` options of a request, bounded by `bound`, the call's deadline. */
function requestInit(
  request: JiraRequest,
  authorization: string,
  bound: AbortSignal,
): RequestInit {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: authorization,
  };
  const init: RequestInit = {
    method: request.method,
    headers,
    // A redirect would carry the credential to another host.
    redirect: "manual",
    signal: bound,
  };
  if (request.form !== undefined) {
    headers["X-Atlassian-Token"] = "no-check";
    init.body = request.form;
  } else if (request.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(request.body);
  }
  if (request.bytes === true) headers.Accept = "*/*";
  return init;
}

/** A successful answer's body: its JSON, `null` when empty. */
function answerBody(text: string, status: number, what: string): unknown {
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new JiraApiError(`Jira returned no JSON on ${what}`, {
      status,
      code: "unreachable",
      sent: true,
    });
  }
}

/** How long a failure's body is waited for: it only words the error, so a stalled one is let go. */
const FAILURE_BODY_WAIT_MS = 1_000;

/** Cancels a reader, never waiting past the wait bound or `signal`: a cancel that never settles is let go. */
async function releaseReader(
  reader: { cancel(): Promise<void> },
  signal: AbortSignal | undefined,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: () => void = () => undefined;
  const letGo = new Promise<void>((resolve) => {
    release = resolve;
    timer = setTimeout(resolve, FAILURE_BODY_WAIT_MS);
    if (signal?.aborted === true) resolve();
    else signal?.addEventListener("abort", release, { once: true });
  });
  try {
    await Promise.race([reader.cancel().catch(() => undefined), letGo]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", release);
  }
}

/** A failure's body, read through a reader this owns: a stalled one is cancelled through it, which releases the stream. */
async function failureBodyText(
  res: Response,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveStalled: (v: "stalled") => void = () => undefined;
  const stop = () => resolveStalled("stalled");
  const stalled = new Promise<"stalled">((resolve) => {
    resolveStalled = resolve;
    timer = setTimeout(stop, FAILURE_BODY_WAIT_MS);
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
  const drain = async (): Promise<"done"> => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return "done";
      text += decoder.decode(chunk.value, { stream: true });
    }
  };
  const settled = drain();
  try {
    const outcome = await Promise.race([settled, stalled]);
    if (outcome === "stalled") {
      settled.catch(() => undefined);
      await releaseReader(reader, signal);
      return "";
    }
    return text + decoder.decode();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** The answer's body; one lost while reading fails a success, and is empty on a failure. */
async function bodyText(
  res: Response,
  signal: AbortSignal | undefined,
  what: string,
): Promise<string> {
  try {
    if (res.ok) return await res.text();
    return await failureBodyText(res, signal);
  } catch (err) {
    if (cancelled(signal)) throw abortedError(signal, true);
    if (!res.ok) return "";
    throw new JiraApiError(
      `Jira answer lost while reading the body on ${what}: ${err instanceof Error ? err.message : String(err)}`,
      { code: "unreachable", sent: true, status: res.status },
    );
  }
}

/** A successful answer's body as bytes; one lost while reading fails the read. */
async function fileBytes(
  res: Response,
  signal: AbortSignal | undefined,
  what: string,
): Promise<Uint8Array> {
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (cancelled(signal)) throw abortedError(signal, true);
    throw new JiraApiError(
      `Jira answer lost while reading the file on ${what}: ${err instanceof Error ? err.message : String(err)}`,
      { code: "unreachable", sent: true, status: res.status },
    );
  }
}

/** The header to send, or the credential's failure as the adapter's error. */
function headerOf(
  header: Outcome<string, CredentialCode>,
  signal: AbortSignal | undefined,
): string {
  if (!header.ok && header.failure.code === "token-command-unavailable")
    throw new JiraApiError(header.failure.reason, { code: "unreachable" });
  if (cancelled(signal)) throw abortedError(signal);
  if (!header.ok)
    throw new JiraApiError(header.failure.reason, { code: "unauthorized" });
  return header.value;
}

/** Sends one request; a request that could not be made fails as unreachable. */
async function send(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  what: string,
): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    if (cancelled(signal)) throw abortedError(signal, true);
    throw new JiraApiError(
      `Jira API unreachable on ${what}: ${err instanceof Error ? err.message : String(err)}`,
      { code: "unreachable", sent: true },
    );
  }
}

/** A 429 limits the credential in the budget until its reset, and ends the call: nothing is sent before then. */
function observeLimit(
  response: Response,
  keys: ReturnType<typeof jiraBudgetKeys>,
  what: string,
  governor: BudgetGovernor | undefined,
): TrackerRateLimited | null {
  if (response.status !== 429 || governor === undefined) return null;
  const until = limitedUntil(currentMs(), response.headers);
  const why = `Jira refused ${what} (HTTP 429)`;
  holdJiraQuota(governor, keys, response.headers, until, why);
  return new TrackerRateLimited("jira", until, why);
}

/** The failure a response that took `tookMs` stands for, `null` for a success: what decides whether a read is sent again. */
function responseFailure(
  res: Response,
  tookMs: number,
): OutboundFailure | null {
  const code = answerClass(res.status, tookMs);
  return code === null
    ? null
    : outboundFailure(code, `Jira API HTTP ${res.status}`, {
        retryAfterMs: retryAfterMs(res.headers),
      });
}

/** One attempt's answer with its body, read inside the attempt. */
interface Read {
  res: Response;
  text?: string;
  bytes?: Uint8Array;
  /** A successful answer's decoded body, read inside the attempt. */
  data?: unknown;
}

/** Keep one call's leased credential and renewal separate from its read retries. */
function leasedSender(
  base: string,
  request: JiraRequest,
  lease: JiraLease,
  bound: AbortSignal,
  fetchImpl: typeof fetch,
  governor: BudgetGovernor | undefined,
  appIdentity: string | null | undefined,
): () => Promise<Read> {
  const what = `${request.method} ${request.path}`;
  const url = requestUrl(base, request);
  let header = headerOf(lease.header, bound);
  const once = (): Promise<Read> => {
    const keys = jiraBudgetKeys(base, header, appIdentity);
    const observation: Attempt = {
      system: "jira",
      credential: keys.credential,
      operation: restOperation(request.method, request.path),
      requests: 0,
      cost: null,
      unit: request.probe ? "points" : "requests",
      estimated: request.probe === true,
    };
    const began = currentMs();
    return recordAttempt(
      observation,
      async () => {
        const admitted = admitJira(governor, keys, request.probe === true);
        if (request.probe) observation.owner = admitted.owner;
        observation.requests = 1;
        observation.cost = 1;
        const res = await send(
          fetchImpl,
          url,
          requestInit(request, header, bound),
          bound,
          what,
        );
        const owner = observeJiraQuota(governor, res.headers, admitted);
        if (request.probe) observation.owner = owner;
        const refused = observeLimit(res, keys, what, governor);
        if (refused !== null) {
          void discardBody(res, bound);
          throw refused;
        }
        if (request.bytes === true && res.ok)
          return { res, bytes: await fileBytes(res, bound, what) };
        const text = await bodyText(res, bound, what);
        if (!res.ok) return { res, text };
        const data = answerBody(text, res.status, what);
        if (request.probe) observation.cost = jiraProbePoints(data);
        return { res, text, data };
      },
      (answer) =>
        responseFailure(answer.res, currentMs() - began)?.code ?? null,
    );
  };
  return async () => {
    let answer = await once();
    if (answer.res.status === 401 && !request.probe) {
      const renewed = await lease.renew(bound);
      if (renewed !== null) {
        try {
          header = headerOf(renewed, bound);
          answer = await once();
          if (answer.res.status === 401) lease.refuseRenewal();
        } finally {
          lease.settleRenewal();
        }
      }
    }
    return answer;
  };
}

/**
 * HTTPS transport to `base`, the site or its API gateway address; each call
 * bounded as a whole by `JIRA_TIMEOUT_MS`. A read that met `unreachable` or
 * `server-fault` is sent once more within that deadline, rechecking credential
 * holds before it is sent; a 429 is never sent again before its reset.
 * A 401 renews the header once, when the
 * credential can be renewed, and sends the request again with it: a 401 is
 * refused before the request is acted on, so a write is not doubled. With
 * `governor` (the machine's request budget), a call is refused locally while
 * the credential is rate limited, and an HTTP 429 limits it until its
 * `Retry-After`. A credential with a stable identity keeps the same app-quota
 * pool across sites and token rotations; the header it resolves to keys the
 * site pool. Both are hashed, never stored.
 */
export function httpTransport(
  base: string,
  authorization: JiraAuthorization,
  fetchImpl: typeof fetch = fetch,
  governor?: BudgetGovernor,
  firstRefusal?: string,
): JiraTransport {
  // Until one request succeeds, a 403 carries `firstRefusal`: a credential
  // the host does not take is refused on the first request.
  let answered = false;
  const system = `jira:${new URL(base).host}`;
  return async (request, signal) => {
    if (cancelled(signal)) throw abortedError(signal);
    const what = `${request.method} ${request.path}`;
    if (request.method !== "GET" && request.idempotent !== true) {
      const refusal = await publicationRefusal({
        system: "jira",
        act: `Jira ${request.method}`,
        repositories: [],
        nodes: [],
      });
      if (refusal !== null)
        throw new JiraApiError(refusal.reason, { code: "unauthorized" });
    }
    // One deadline for the whole call: the token command, the request, a
    // renewal and the request sent again all spend the same budget.
    const deadlineAt = currentMs() + JIRA_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(JIRA_TIMEOUT_MS);
    const bound =
      signal === undefined ? deadline : AbortSignal.any([deadline, signal]);
    const lease = await authorization.lease(bound);
    if (cancelled(signal)) throw abortedError(signal);
    const sender = leasedSender(
      base,
      request,
      lease,
      bound,
      fetchImpl,
      governor,
      authorization.appIdentity,
    );
    let tookMs = 0;
    // Once an attempt has begun, a cancellation may have cut a request that
    // landed: `retryRead` throws the bare reason, which carries no marker.
    let dispatched = false;
    // The attempt reads and decodes the body too: a peer that drops the
    // connection after its headers, or answers with no JSON, is `unreachable`
    // inside the retry and the hold.
    const timed = async (): Promise<Read> => {
      const began = currentMs();
      dispatched = true;
      const answer = await sender();
      tookMs = currentMs() - began;
      return answer;
    };
    const failureOf = (answer: Read) => responseFailure(answer.res, tookMs);
    const read = await guarded(
      system,
      () =>
        retryRead(timed, {
          read:
            !request.probe &&
            (request.method === "GET" || request.idempotent === true),
          signal: bound,
          deadlineAt,
          failureOf,
        }),
      failureOf,
      (failure) => {
        throw new JiraApiError(failure.reason, { code: failure.code });
      },
      bound,
    ).catch((err: unknown) => {
      // A call cancelled once its request was dispatched keeps that fact: a
      // write may have landed.
      const sent = dispatched || (err instanceof JiraApiError && err.sent);
      if (cancelled(signal)) throw abortedError(signal, sent);
      if (cancelled(bound)) throw abortedError(bound, sent);
      throw err;
    });
    const res = read.res;
    if (read.bytes !== undefined) {
      answered = true;
      return read.bytes;
    }
    const text = read.text ?? "";
    if (!res.ok) {
      const failure = httpFailure(res.status, res.headers, text, what, tookMs);
      if (res.status !== 403 || answered || firstRefusal === undefined)
        throw failure;
      throw new JiraApiError(`${failure.message} (${firstRefusal})`, {
        status: failure.status,
        code: failure.code,
        retryAfterMs: failure.retryAfterMs,
        errorMessages: failure.errorMessages,
        errors: failure.errors,
      });
    }
    answered = true;
    return read.data;
  };
}

/**
 * The transport the environment's credential supports, to `base`. A missing
 * or unreadable credential fails the first request rather than the opening,
 * so reading keys works offline.
 */
export function defaultTransport(
  base: string,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): JiraTransport {
  const credential = resolveJiraCredential(env);
  if (!credential.ok) {
    const { reason } = credential.failure;
    return async () => {
      throw new JiraApiError(`${reason}; ${JIRA_CREDENTIAL_HELP}`, {
        code: "unauthorized",
      });
    };
  }
  return jiraTransportWithCredential(
    base,
    credential.value,
    jiraAuthorization(credential.value),
    fetchImpl,
  );
}

/** Use the same credential lease for scope discovery and the governed search. */
function jiraTransportWithCredential(
  base: string,
  credential: JiraCredential,
  authorization: JiraAuthorization,
  fetchImpl: typeof fetch = fetch,
): JiraTransport {
  const refusal = bearerOnSite(credential, base);
  if (refusal !== null)
    return async () => {
      throw new JiraApiError(refusal, { code: "unauthorized" });
    };
  const variable = bearerVariable(credential);
  return httpTransport(
    base,
    authorization,
    fetchImpl,
    defaultGovernor(),
    variable === null || new URL(base).hostname === "api.atlassian.com"
      ? undefined
      : `the Bearer token from ${variable} was refused by ${new URL(base).hostname}; check that this host accepts a Bearer token at its own address`,
  );
}

/** The variable that supplies a Bearer token, `null` for any other credential. */
function bearerVariable(credential: JiraCredential): string | null {
  if (credential.kind === "bearer") return "JIRA_BEARER_TOKEN";
  if (credential.kind === "command") return "JIRA_TOKEN_COMMAND";
  return null;
}

/**
 * Why a Bearer credential cannot go to `base`, `null` when it can. An
 * Atlassian Cloud site answers a Bearer token with a 403 that names no
 * cause: those tokens belong to the API gateway (`issue_tracker.jira.api_base`).
 * A site another host serves, allowed through `JIRA_ALLOWED_HOSTS`, may take
 * a personal access token at its own address and is left alone.
 */
function bearerOnSite(credential: JiraCredential, base: string): string | null {
  const variable = bearerVariable(credential);
  if (variable === null) return null;
  if (!new URL(base).hostname.toLowerCase().endsWith(".atlassian.net"))
    return null;
  return `${variable} gives a Bearer token, which Atlassian Cloud accepts only through its API gateway, not at ${new URL(base).hostname}: set issue_tracker.jira.api_base to https://api.atlassian.com/ex/jira/<cloud id>`;
}
