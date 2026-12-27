import { countLoopRead, measureLoopWork } from "../loop-stalls.ts";
// Scope: one HTTP request to a source and what its answer means to the
// governed call (ADR-0021). A credential goes to the one address the Hub was
// built with: no redirect is followed and certificates are always checked.
// Nothing here quotes an answer, because an error text can repeat a secret.
import { bounded } from "../../core/bounded-wait.ts";
import type { BreakerStore } from "../../core/breaker-store.ts";
import {
  type Deadline,
  type HubClock,
  startDeadline,
} from "../../core/clock.ts";
import type { SendResult } from "../../core/governed-call.ts";
import type { OutboundBudget } from "../../core/outbound-budget.ts";
import { type Fields, fieldsOf } from "../source-bindings/answer-fields.ts";

import type { GithubBudget, GithubResource } from "./github-budget.ts";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** What one answer says about the credential it was sent with: the source
 * refused it, or took it. Most failures say neither. */
export type CredentialVerdict = "refused" | "accepted";

export interface HttpOptions {
  readonly fetch: Fetch;
  readonly clock: HubClock;
  /** The budget a repeated request is charged to, like the first one. */
  readonly budget: OutboundBudget;
  /** The circuit breaker a repeated request checks before sending again. */
  readonly store: BreakerStore;
  readonly requestId: () => string;
  /** Ends every request when the Hub stops. A request that it ended says
   * nothing about the source, so it opens no hold. */
  readonly stopping?: AbortSignal;
  readonly githubBudget?: GithubBudget;
  readonly onGithubWait?: (
    request: HttpRequest,
    resource: GithubResource,
    retryAtMs: number,
  ) => void;
  /** Told what each answer says about the credential, with the
   * authorization that was sent. */
  readonly onCredential?: (verdict: CredentialVerdict, sent: string) => void;
}

/** Keep only the verdicts of requests sent with the credential in use now: a
 * late answer to a replaced token says nothing about its successor. */
export function onCurrentCredential<
  Options extends Pick<HttpOptions, "onCredential">,
>(options: Options, current: () => string | undefined): Options {
  const { onCredential } = options;
  return onCredential === undefined
    ? options
    : {
        ...options,
        onCredential: (verdict, sent) => {
          if (sent === current()) onCredential(verdict, sent);
        },
      };
}

export interface HttpRequest {
  readonly onSend?: ((atMs: number) => void) | undefined;
  readonly key: string;
  readonly budgetKey?: string | undefined;
  readonly priority?: boolean | undefined;
  readonly url: string;
  /** Without it the token has ended, and nothing is sent. */
  readonly authorization: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  /** A GraphQL query and its variables, sent as JSON by a POST. Without it the
   * request is a GET. */
  readonly graphql?: Fields;
  /** The body of a REST write, sent as JSON by a POST. */
  readonly write?: Fields;
  /** An asynchronous REST action that answers with an empty 202. */
  readonly acceptedPost?: true;
  /** Keep a whole number that JavaScript would round as its text. */
  readonly exactNumbers?: true;
  /** Byte bound for a raw text response, returned as a prefix if larger. */
  readonly rawBytes?: number;
  readonly deadline: Deadline;
  /** How this kind of source names the end of a spent quota. Without it,
   * GitHub's way. */
  readonly quotaReset?: QuotaReset | undefined;
}

/** When a spent quota returns, or null when the headers do not say. */
export type QuotaReset = (headers: Headers, nowMs: number) => number | null;

export interface HttpAnswer {
  readonly headers: Headers;
  readonly body: unknown;
  readonly truncated?: boolean;
}

/** The pause before the one repeat of a request that met an outage. */
const RETRY_MS = 250;
/** A token that has ended is looked for again this soon. A refusal by the
 * source itself names no time, and holds the item for much longer. */
const RENEWED_MS = 60_000;
/** The most an answer may hold. A full page of the largest query is far
 * smaller. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

const refused = (
  code: "access-missing" | "cancelled" | "invalid-reply",
): SendResult<never> => ({ kind: "refused", code });

const outage = (cause: "unreachable" | "server-fault"): SendResult<never> => ({
  kind: "remote-failure",
  cause,
  exhausted: false,
});

/** The wait of a spent quota, with its end when the source names one. */
function quotaWait(resetAtMs: number | null): SendResult<never> {
  return {
    kind: "refused",
    code: "quota-wait",
    ...(resetAtMs !== null && Number.isSafeInteger(resetAtMs)
      ? { resetAtMs }
      : {}),
  };
}

/** A header's whole number, or null when it holds none. */
function wholeNumber(headers: Headers, name: string): number | null {
  const text = headers.get(name);
  return text !== null && /^\d{1,15}$/.test(text) ? Number(text) : null;
}

/** A header's signed whole number, or null when it holds none. */
function signedNumber(headers: Headers, name: string): number | null {
  const text = headers.get(name);
  return text !== null && /^-?\d{1,15}$/.test(text) ? Number(text) : null;
}

/** When a spent quota returns, as GitHub (in seconds) or Linear (in
 * milliseconds) says it. */
function windowResetOf(headers: Headers): number | null {
  const complexity = wholeNumber(headers, "x-complexity");
  const spentEnds: number[] = [];
  const namedEnds: number[] = [];
  for (const window of [
    "requests",
    "complexity",
    "endpoint-requests",
  ] as const) {
    const end = wholeNumber(headers, `x-ratelimit-${window}-reset`);
    if (end === null) continue;
    namedEnds.push(end);
    const remaining = signedNumber(headers, `x-ratelimit-${window}-remaining`);
    const short =
      window === "complexity" &&
      remaining !== null &&
      complexity !== null &&
      remaining < complexity;
    if ((remaining !== null && remaining <= 0) || short) spentEnds.push(end);
  }
  if (spentEnds.length > 0) return Math.max(...spentEnds);
  if (namedEnds.length > 0) return Math.max(...namedEnds);
  const reset = wholeNumber(headers, "x-ratelimit-reset");
  return reset === null ? null : reset * 1_000;
}

/** The end that Retry-After names, which governs the wait of every source. */
function retryAfter(headers: Headers, nowMs: number): number | null {
  const after = wholeNumber(headers, "retry-after");
  const named = nowMs + (after ?? 0) * 1_000;
  return after !== null && Number.isSafeInteger(named) ? named : null;
}

/** The same end, unless it is now: a wait of zero would let the readers of a
 * shared quota ask without a pause. */
export const namedQuotaReset: QuotaReset = (headers, nowMs) => {
  const named = retryAfter(headers, nowMs);
  return named !== null && named > nowMs ? named : null;
};

const githubQuotaReset: QuotaReset = (headers, nowMs) =>
  retryAfter(headers, nowMs) ?? windowResetOf(headers);

/** Linear refills during the window, so its end is only the longest wait. */
export const linearQuotaReset =
  (backoffMs: number): QuotaReset =>
  (headers, nowMs) => {
    const named = namedQuotaReset(headers, nowMs);
    if (named !== null) return named;
    const reset = windowResetOf(headers);
    return Math.min(
      nowMs + backoffMs,
      reset !== null && reset > nowMs ? reset : Infinity,
    );
  };

function isSpent({ status, headers }: Response): boolean {
  return (
    status === 429 ||
    (status === 403 &&
      (headers.has("retry-after") ||
        headers.get("x-ratelimit-remaining") === "0"))
  );
}

/** What the status alone says went wrong, or undefined when the body decides. */
function statusFailure(
  response: Response,
  nowMs: number,
  quotaReset: QuotaReset,
): SendResult<never> | undefined {
  if (isSpent(response)) return quotaWait(quotaReset(response.headers, nowMs));
  if (response.status >= 500) return outage("server-fault");
  if (response.status === 401)
    return { kind: "refused", code: "access-missing", credentialRefused: true };
  return response.status === 404 ? refused("access-missing") : undefined;
}

/** Consume a bounded prefix. Leaving the loop cancels the rest of the body. */
async function textPrefix({ body }: Response, limit: number) {
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of body ?? []) {
    const kept = chunk.subarray(0, limit - bytes);
    bytes += kept.byteLength;
    text += measureLoopWork(() => {
      countLoopRead(0, kept.byteLength);
      return decoder.decode(kept, { stream: true });
    });
    if (kept.byteLength < chunk.byteLength) return { text, truncated: true };
  }
  return { text: text + decoder.decode(), truncated: false };
}

async function textOf(response: Response, limit = MAX_ANSWER_BYTES) {
  const { text, truncated } = await textPrefix(response, limit);
  return truncated ? undefined : text;
}

const exactNumber = (
  _key: string,
  value: unknown,
  context?: { readonly source?: string },
) =>
  typeof value === "number" &&
  !Number.isSafeInteger(value) &&
  /^\d+$/.test(context?.source ?? "")
    ? context?.source
    : value;

async function forbiddenAnswer(
  response: Response,
  nowMs: number,
  limit?: number,
) {
  const text = await textOf(response, limit);
  try {
    const body = text === undefined ? undefined : JSON.parse(text);
    if (secondaryMessage(fieldsOf(body)?.message))
      return quotaWait(nowMs + 60_000);
  } catch {
    // The response's authorization refusal is enough when there is no JSON.
  }
  return refused("access-missing");
}

async function readAnswer(
  response: Response,
  request: HttpRequest,
  nowMs: number,
): Promise<SendResult<HttpAnswer>> {
  const { headers } = response;
  const { quotaReset = githubQuotaReset } = request;
  const failure = statusFailure(response, nowMs, quotaReset);
  if (failure !== undefined) {
    await response.body?.cancel();
    return failure;
  }
  if (response.status === 403)
    return await forbiddenAnswer(response, nowMs, request.rawBytes);
  if (request.acceptedPost) {
    await response.body?.cancel();
    return response.status === 202
      ? { kind: "success", value: { headers, body: null } }
      : refused("invalid-reply");
  }
  if (request.rawBytes !== undefined)
    return await rawAnswer(response, request.headers.Accept, request.rawBytes);
  const text = await textOf(response);
  if (text === undefined) return refused("invalid-reply");
  let body: unknown;
  try {
    body = measureLoopWork(() =>
      JSON.parse(text, request.exactNumbers && exactNumber),
    );
  } catch {
    return refused("invalid-reply");
  }
  // Linear refuses a query with 400 and a GraphQL body that says why.
  const answer = { headers, body };
  if (request.graphql !== undefined) {
    const failed = graphqlFailure(answer, nowMs, quotaReset);
    if (failed !== undefined) return failed;
  }
  return response.ok
    ? { kind: "success", value: answer }
    : refused("invalid-reply");
}

async function rawAnswer(
  response: Response,
  accept: string | undefined,
  limit: number,
): Promise<SendResult<HttpAnswer>> {
  const { headers } = response;
  const type = headers.get("content-type")?.split(";", 1)[0];
  if (response.status !== 200 || type !== accept) {
    await response.body?.cancel();
    return refused("invalid-reply");
  }
  const { text, truncated } = await textPrefix(response, limit);
  return { kind: "success", value: { headers, body: text, truncated } };
}

const secondaryMessage = (message: unknown) =>
  typeof message === "string" &&
  /secondary rate limit|abuse detection/i.test(message);

type SendOptions = Pick<
  HttpOptions,
  | "fetch"
  | "clock"
  | "stopping"
  | "githubBudget"
  | "onGithubWait"
  | "onCredential"
>;

/** A 401 refuses the credential, and so does an authentication error inside a
 * GraphQL answer. A 403 or 404 names one item this credential may not see. */
function credentialVerdict(
  status: number,
  answer: SendResult<HttpAnswer>,
): CredentialVerdict | undefined {
  if (status === 401) return "refused";
  if (answer.kind === "success") return "accepted";
  return answer.kind === "refused" &&
    answer.code === "access-missing" &&
    status !== 403 &&
    status !== 404
    ? "refused"
    : undefined;
}

/** Tell the transport what one answer says about its credential. */
function toldCredential(
  { onCredential }: SendOptions,
  sent: string,
  status: number,
  answer: SendResult<HttpAnswer>,
): SendResult<HttpAnswer> {
  const verdict = credentialVerdict(status, answer);
  try {
    if (verdict !== undefined) onCredential?.(verdict, sent);
  } catch {
    // A token file that cannot be read now tells nothing, and the answer the
    // source gave stays what it was.
  }
  return answer;
}

async function githubAnswer(
  options: SendOptions,
  request: HttpRequest,
  response: Response,
  resource: GithubResource,
) {
  const now = options.clock.wallMs();
  const budget = options.githubBudget;
  budget?.observe(resource, response.headers);
  const answer = await readAnswer(response, request, now);
  if (!budget || answer.kind !== "refused" || answer.code !== "quota-wait")
    return answer;
  const primary = response.headers.get("x-ratelimit-remaining") === "0";
  const retryAtMs = primary
    ? Math.max(
        answer.resetAtMs ?? 0,
        (wholeNumber(response.headers, "x-ratelimit-reset") ?? 0) * 1_000,
      )
    : now + (wholeNumber(response.headers, "retry-after") ?? 60) * 1_000;
  const named = retryAtMs > now ? retryAtMs : now + 60_000;
  if (!primary || response.headers.has("retry-after")) budget.secondary(named);
  if (primary) budget.hold(resource, named);
  const until = budget.wait(resource, true) ?? named;
  options.onGithubWait?.(request, resource, until);
  return quotaWait(until);
}

/** Send a request one time, unless its token has ended. */
export async function sendOnce(
  options: SendOptions,
  request: HttpRequest,
): Promise<SendResult<HttpAnswer>> {
  const { authorization } = request;
  return authorization === undefined
    ? {
        kind: "refused",
        code: "access-missing",
        resetAtMs: options.clock.wallMs() + RENEWED_MS,
        unsent: true,
      }
    : await sendAs(authorization, options, request);
}

/** What a request sends. JSON makes it a POST. */
function sending({
  graphql,
  write,
  acceptedPost,
}: Pick<HttpRequest, "graphql" | "write" | "acceptedPost">) {
  const json = graphql ?? write;
  return json === undefined
    ? { method: acceptedPost ? "POST" : "GET", contentType: {}, content: {} }
    : {
        method: "POST",
        contentType: { "Content-Type": "application/json" },
        content: { body: JSON.stringify(json) },
      };
}

async function sendAs(
  authorization: string,
  options: SendOptions,
  request: HttpRequest,
): Promise<SendResult<HttpAnswer>> {
  const { fetch, clock, stopping, githubBudget, onGithubWait } = options;
  const { url, headers, graphql, deadline } = request;
  const { method, contentType, content } = sending(request);
  const resource = graphql === undefined ? "core" : "graphql";
  // The eight-pull batch uses about nine points. Keep room for ten for a
  // background GraphQL operation until GitHub reports the actual balance.
  const cost = resource === "graphql" && !request.priority ? 10 : 1;
  const wait = githubBudget?.wait(resource, request.priority === true, cost);
  if (wait !== undefined) {
    onGithubWait?.(request, resource, wait);
    return {
      kind: "refused",
      code: "quota-wait",
      resetAtMs: wait,
      unsent: true,
    };
  }
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.ceil(deadline.remainingMs())),
  );
  const finish = githubBudget?.begin(resource, cost);
  try {
    request.onSend?.(clock.wallMs());
    const response = await fetch(url, {
      method,
      headers: {
        "User-Agent": "jig-hub",
        Authorization: authorization,
        ...headers,
        ...contentType,
      },
      ...content,
      redirect: "manual",
      tls: { rejectUnauthorized: true },
      signal: AbortSignal.any(
        [timeout, deadline.signal, stopping].filter(
          (signal) => signal !== undefined,
        ),
      ),
    } as BunFetchRequestInit);
    return toldCredential(
      options,
      authorization,
      response.status,
      githubBudget
        ? await githubAnswer(options, request, response, resource)
        : await readAnswer(response, request, clock.wallMs()),
    );
  } catch {
    // The request got no answer. Its own error can name an address, and the
    // class is all a caller may learn.
    return deadline.expired() || stopping?.aborted
      ? refused("cancelled")
      : outage("unreachable");
  } finally {
    finish?.();
  }
}

/** Whether the key's circuit breaker is closed, held, or could not be read. */
async function breakerState(
  { clock, store }: Pick<HttpOptions, "clock" | "store">,
  key: string,
  deadline: Deadline,
  signal: AbortSignal,
): Promise<"closed" | "held" | "unavailable"> {
  const read = await bounded(clock, deadline, (boundedSignal) =>
    store.read(key, AbortSignal.any([boundedSignal, signal])),
  );
  if (read.kind !== "done" || !read.value.ok) return "unavailable";
  return read.value.value.state === "closed" ? "closed" : "held";
}

/** Settle a retry reservation within the deadline or one cleanup turn. */
async function settleRetry(
  { budget, clock }: Pick<HttpOptions, "budget" | "clock">,
  reservationId: string,
  deadline: Deadline,
  sent: boolean,
): Promise<void> {
  const expired = deadline.aborted() || deadline.expired();
  const bound = expired
    ? startDeadline(clock, { allowancesMs: [0] })
    : deadline;
  await bounded(
    clock,
    bound,
    (signal) => budget.settle(reservationId, { sent }, signal),
    { invokeExpired: expired },
  );
}

/** Charge the repeat of a request. Without a charge or a closed breaker there
 * is no repeat. */
async function repeat(
  options: HttpOptions,
  request: HttpRequest,
): Promise<SendResult<HttpAnswer> | "held" | undefined> {
  const { budget, clock, requestId, stopping } = options;
  const { key, deadline } = request;
  const signal = AbortSignal.any(
    [deadline.signal, stopping].filter(
      (each): each is AbortSignal => each !== undefined,
    ),
  );
  const stopOr = <Fallback>(fallback: Fallback) =>
    stopping?.aborted ? refused("cancelled") : fallback;
  const stateOr = (state: "held" | "unavailable") =>
    stopOr(state === "held" ? "held" : undefined);
  if ((await clock.sleep(RETRY_MS, signal)) === "aborted")
    return stopOr(undefined);
  if (deadline.expired()) return undefined;
  const before = await breakerState(options, key, deadline, signal);
  if (before !== "closed") return stateOr(before);
  const reserved = await budget.reserve(
    {
      key: request.budgetKey ?? key,
      kind: "call",
      cost: 1,
      requestId: requestId(),
    },
    signal,
  );
  if (!reserved.ok) return stopOr(undefined);
  const after = await breakerState(options, key, deadline, signal);
  if (after !== "closed") {
    await settleRetry(options, reserved.value.id, deadline, false);
    return stateOr(after);
  }
  if (reserved.value.canSend?.() === false) {
    await settleRetry(options, reserved.value.id, deadline, false);
    return stopOr("held");
  }
  const answer = await sendOnce(options, request);
  if (answer.kind === "refused" && answer.unsent) {
    await settleRetry(options, reserved.value.id, deadline, false);
    return {
      kind: "refused",
      code: answer.code,
      ...(answer.resetAtMs === undefined
        ? {}
        : { resetAtMs: answer.resetAtMs }),
    };
  }
  await settleRetry(options, reserved.value.id, deadline, true);
  return answer;
}

/** Send a read, and once more when the first met an outage. A failure that
 * remains has spent every attempt, which is what opens the circuit breaker.
 * A server fault of one query can be told apart: "split" leaves the repeat to
 * smaller queries, and "isolate" repeats without opening the breaker. With
 * "isolate-all" no failure opens it, also when no answer came. "once" and
 * "isolate-once" send a single attempt without repeating: "once" exhausts on
 * any remote failure, while "isolate-once" never opens the breaker. */
export async function sendRead(
  options: HttpOptions,
  request: HttpRequest,
  faults:
    | "retry"
    | "split"
    | "isolate"
    | "isolate-all"
    | "once"
    | "isolate-once" = "retry",
): Promise<SendResult<HttpAnswer>> {
  const isolated = (answer: SendResult<HttpAnswer>) =>
    faults !== "retry" &&
    faults !== "once" &&
    answer.kind === "remote-failure" &&
    (faults === "isolate-all" ||
      faults === "isolate-once" ||
      answer.cause === "server-fault");
  const first = await sendOnce(options, request);
  if (first.kind !== "remote-failure") return first;
  if (faults === "once") return { ...first, exhausted: true };
  if (faults === "isolate-once" || (faults === "split" && isolated(first)))
    return first;
  const last = await repeat(options, request);
  if (last === "held") return first;
  const final = last ?? first;
  return final.kind === "remote-failure" && !isolated(final)
    ? { ...final, exhausted: true }
    : final;
}

/** The errors of a GraphQL answer, by the name each source gives their kind. */
export function errorsOf(body: unknown): readonly string[] {
  const errors = fieldsOf(body)?.errors;
  if (errors === undefined || errors === null) return [];
  return (Array.isArray(errors) ? errors : [undefined]).map((error) => {
    const fields = fieldsOf(error);
    const extensions = fieldsOf(fields?.extensions);
    const type = fields?.type ?? extensions?.code;
    return typeof type === "string" ? type : "";
  });
}

/** The failure of a whole GraphQL request inside an HTTP success. Undefined
 * when its errors are about single fields, which a reader must judge. */
function graphqlFailure(
  { headers, body }: HttpAnswer,
  nowMs: number,
  quotaReset: QuotaReset,
): SendResult<never> | undefined {
  const errors = errorsOf(body);
  if (errors.length === 0) return undefined;
  const named = fieldsOf(body)?.errors;
  if (
    Array.isArray(named) &&
    named.some((error) => secondaryMessage(fieldsOf(error)?.message))
  ) {
    const after = wholeNumber(headers, "retry-after") ?? 60;
    return quotaWait(nowMs + after * 1_000);
  }
  const is = (...types: readonly string[]) =>
    errors.some((type) => types.includes(type));
  if (is("RATE_LIMITED", "RATELIMITED"))
    return quotaWait(quotaReset(headers, nowMs));
  if (is("AUTHENTICATION_ERROR")) return refused("access-missing");
  const data = fieldsOf(body)?.data;
  if (data !== undefined && data !== null) return undefined;
  if (is("SERVICE_UNAVAILABLE", "INTERNAL_SERVER_ERROR"))
    return outage("server-fault");
  return refused("invalid-reply");
}
