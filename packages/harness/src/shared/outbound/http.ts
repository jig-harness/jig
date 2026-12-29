/**
 * One governed HTTP request to a system that reports no rate limit of its
 * own: an incoming webhook (ntfy, Slack, Discord), whose address is the
 * credential ([ADR-0021](../../../docs/adr/ADR-0021-outbound-calls-are-governed.md),
 * [design/outbound-calls.md](../../../design/outbound-calls.md)).
 *
 * - **A deadline.** Every request is bounded by `timeoutMs` and by the
 *   caller's `signal`; a request past either ends as `unreachable`, marked
 *   `sent`, since it may have arrived.
 * - **The closed failure classes.** A status, a network error or an abort is
 *   read here alone and answered as one of `failure.ts`'s classes; a 429 is
 *   `rate-limited`, and a redirect is `invalid`, since a webhook that moved
 *   is not followed with its credential.
 * - **The budget record's hold.** A 429 holds the destination in the
 *   machine's budget record (`budget.ts`, keyed by a hash of the address)
 *   until its `Retry-After`, or, naming none, for a minute doubled with each
 *   refusal in a row up to fifteen. While it holds, no request to that
 *   address leaves the machine, from this process or another: each answers
 *   `rate-limited` until the time it clears, marked `unsent`. These systems
 *   report no balance, so the record keeps no window, only the hold.
 * - **The ledger.** Each request adds to the outbound cost ledger under
 *   `system`, the operation and a hash of the address, never the address:
 *   one request when it left, none when the hold refused it.
 * - **The run's hold.** In a run that holds systems that do not answer (the
 *   dispatcher's tick, `hold.ts`), a destination that met `unreachable` or
 *   `server-fault` is not asked again in the run, and the next run probes it
 *   once first; a request that hold refuses is marked `unsent` too.
 *
 * `readHttp` sends a read the same way, for a system whose answer the caller
 * parses (a provider's usage windows): its hold and its ledger row are keyed
 * by a value the caller names that stands for the credential without being
 * it, and the caller's reader classifies the answer.
 *
 * A webhook answer's body is not read. The address never appears in a reason, a
 * ledger row or a hold. A reason names the destination by `destination`, a
 * label the caller chooses that holds no secret. Only `https:` addresses are
 * sent, and `http:` to the loopback host (`localhost`, `127.0.0.1`,
 * `[::1]`), which a test or a relay on the same machine listens on. An
 * `https:` address on a private, loopback or internal host is refused, so an
 * address from the environment cannot aim a post at the machine's network.
 */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { errnoCode } from "../../../../../plugin/shared/errors.ts";
import { currentMs, isoFromMs } from "../../../../../plugin/shared/time.ts";
import {
  type BudgetGovernor,
  budgetGovernor,
  credentialKey,
  isRateLimited,
  sqliteBudgetStore,
} from "../../../../../plugin/shared/outbound/budget.ts";
import {
  answerClass,
  type FailureClass,
  type OutboundFailure,
  outboundFailure,
  retryAfterMs,
} from "../../../../../plugin/shared/outbound/failure.ts";
import { guarded } from "../../../../../plugin/shared/outbound/hold.ts";
import {
  currentLedgerPath,
  recordCall,
} from "../../../../../plugin/shared/outbound/ledger.ts";
import { waitForRetry } from "../../../../../plugin/shared/outbound/retry.ts";

/** One request. */
export interface HttpRequest {
  /** The system, as the ledger names it (`webhook`). */
  system: string;
  /** The operation, as the ledger names it. */
  operation: string;
  /** Where the request goes. A webhook address is itself a credential. */
  url: string;
  /** A name for the destination that holds no secret, for reasons and the hold. */
  destination: string;
  method?: "POST" | "PUT" | "GET";
  headers?: Record<string, string>;
  /** What is posted; none for a read. */
  body?: string;
  /** The longest the request may take. */
  timeoutMs: number;
  /** Ends the request when it aborts. */
  signal?: AbortSignal | undefined;
  /** The platform's `fetch`, unless a test hands another. */
  fetchImpl?: typeof fetch | undefined;
  /** The budget record the destination's hold is kept in; the machine's, beside the ledger, unless a test hands another. */
  governor?: BudgetGovernor | undefined;
  /** Runs after admission, right before `fetch`: returning a failure refuses the send without recording a sent request. It is handed the request's signal so an asynchronous check can stop with it, and is bounded by that signal even when it does not. */
  beforeSend?:
    | ((
        signal: AbortSignal,
      ) => OutboundFailure | null | Promise<OutboundFailure | null>)
    | undefined;
}

/** What answered a request that succeeded. */
export interface HttpAnswer {
  status: number;
  tookMs: number;
}

/** A request's answer; a failure marked `unsent` never left the machine, so it says nothing of the destination. */
export type HttpOutcome = HttpResult<HttpAnswer>;

interface HttpExchange<T> {
  address(raw: string): Outcome<URL, "invalid">;
  read(response: Response, tookMs: number): Promise<HttpResult<T>>;
  budgetAddress: string;
  unansweredScope?: string;
  useFallbackFloor?: boolean;
}

export type HttpResult<T> =
  | { ok: true; value: T }
  | { ok: false; failure: OutboundFailure; unsent?: true };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A failure of a request that was not sent. */
function unsent(failure: OutboundFailure): HttpResult<never> {
  return { ok: false, failure, unsent: true };
}

/** How long a 429 that names no wait holds the destination: a minute, doubled for each in a row, up to fifteen. */
const UNNAMED_WAIT = { floorMs: 60_000, capMs: 15 * 60_000 };

// Scoped reads recheck the local budget without blocking the event loop.
const ADMISSION_WAIT_MS = 100;
const ADMISSION_POLL_MS = 10;

const governors = new Map<string, BudgetGovernor>();
const nonblockingGovernors = new Map<string, BudgetGovernor>();

/** The machine's budget record, in the database the ledger writes (a test's isolated one, `withLedgerPath`). */
function machineGovernor(nonblocking: boolean): BudgetGovernor {
  const path = currentLedgerPath();
  const cache = nonblocking ? nonblockingGovernors : governors;
  let governor = cache.get(path);
  if (governor === undefined) {
    governor = budgetGovernor(
      sqliteBudgetStore(path, nonblocking ? 0 : undefined),
    );
    cache.set(path, governor);
  }
  return governor;
}

/** Whether an IPv6 literal (no brackets) is the machine's own, a unique-local, a link-local or an IPv4-mapped address. */
function internalV6(host: string): boolean {
  return (
    host === "::" || host === "::1" || /^(fc|fd|fe[89ab]|::ffff:)/.test(host)
  );
}

/** The first two octets that make a private, loopback or link-local IPv4 literal, as a pattern over `a.b`. */
const PRIVATE_V4 =
  /^(0|10|127)\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

/** Whether `hostname` names the machine or its network, by how it is spelled (a trailing dot is ignored); the name's resolution is not checked, since the address is the operator's own setting. A private, loopback or link-local IP literal, `localhost`, or a name with no dot or on a local-only suffix. */
function internalHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (host.includes(":")) return internalV6(host);
  return (
    PRIVATE_V4.test(host) ||
    !host.includes(".") ||
    /\.(localhost|local|internal|lan|home|corp|intranet)$/.test(host)
  );
}

/** The address `raw` names when it is one this transport sends to; why not, without the address, when it is not. */
export function httpAddress(raw: string): Outcome<URL, "invalid"> {
  if (!URL.canParse(raw))
    return failed("invalid", "it is not an absolute address");
  const url = new URL(raw);
  if (url.protocol === "https:") {
    return internalHost(url.hostname)
      ? failed("invalid", "its host is on the machine or an internal network")
      : ok(url);
  }
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return ok(url);
  return failed(
    "invalid",
    "it is neither an https: address nor an http: address on the loopback host",
  );
}

/** The platform error's own short name (`ConnectionRefused`, `TypeError`), never its message, which may hold the address. */
function errorName(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z_]{1,40}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name)
    ? error.name
    : "an unknown error";
}

/** Cancel the answer's body, unread; a cancel that fails changes nothing. */
function discard(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

/** The class and reason of an answer that is not a success; `null` for a success. */
export function answerFailure(
  request: Pick<HttpRequest, "destination">,
  response: Response,
  tookMs: number,
  acceptRetryAfter = true,
): OutboundFailure | null {
  const { status } = response;
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400)
    return outboundFailure(
      "invalid",
      `${request.destination} answered HTTP ${status}, a redirect, which is not followed`,
    );
  const code: FailureClass = answerClass(status, tookMs) ?? "invalid";
  if (code === "rate-limited") {
    const wait = acceptRetryAfter ? retryAfterMs(response.headers) : null;
    return outboundFailure(
      "rate-limited",
      `${request.destination} answered HTTP ${status}: it asks to wait${wait === null ? "" : ` ${Math.ceil(wait / 1000)}s`}`,
      { retryAfterMs: wait, until: wait === null ? null : currentMs() + wait },
    );
  }
  return outboundFailure(
    code,
    `${request.destination} answered HTTP ${status}`,
  );
}

/** Why a request that never left was not sent; `null` when it may be sent. */
function notSendable(
  request: HttpRequest,
  acceptAddress: HttpExchange<unknown>["address"],
): OutboundFailure | null {
  const address = acceptAddress(request.url);
  if (!address.ok)
    return outboundFailure(
      "invalid",
      `${request.destination} was not sent: its address ${address.failure.reason}`,
    );
  return request.signal?.aborted === true ? stoppedFirst(request) : null;
}

/** The failure of a request `fetch` threw for: past its deadline or stopped (it may have arrived), or never connected. */
function thrownFailure(
  request: HttpRequest,
  error: unknown,
  signal: AbortSignal,
  deadline: AbortSignal,
  timeoutMs: number,
): OutboundFailure {
  if (!signal.aborted)
    return outboundFailure(
      "unreachable",
      `${request.destination} could not be reached (${errorName(error)})`,
    );
  return outboundFailure(
    "unreachable",
    deadline.aborted
      ? `${request.destination} gave no answer within ${timeoutMs}ms; it may have arrived`
      : `${request.destination} was stopped before it answered; it may have arrived`,
    { sent: true },
  );
}

/** Whether the budget record holds the destination: the failure a request answers then, else `null` with the time it was admitted. */
function admitted(
  governor: BudgetGovernor,
  key: string,
  request: HttpRequest,
  nonblocking: boolean,
): { held: OutboundFailure } | { at: number } {
  try {
    return {
      at: governor.admit(request.system, key, {
        windows: [],
        reserve: null,
        ...(nonblocking ? { nonblocking } : {}),
      }),
    };
  } catch (error) {
    if (!isRateLimited(error)) {
      if (
        nonblocking &&
        /^SQLITE_(BUSY|LOCKED)(_|$)/.test(errnoCode(error) ?? "")
      )
        return {
          held: outboundFailure(
            "local-contention",
            `${request.destination} was not asked because the local request budget was busy`,
          ),
        };
      return { at: currentMs() };
    }
    return {
      held: outboundFailure(
        "rate-limited",
        `${request.destination} asked to wait until ${isoFromMs(error.resetAt)}; nothing is sent to it before then`,
        { until: error.resetAt },
      ),
    };
  }
}

/** Give the local budget lock a fraction of the time left for a scoped read. */
async function retryAdmission(
  governor: BudgetGovernor,
  key: string,
  request: HttpRequest,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<ReturnType<typeof admitted>> {
  const began = performance.now();
  const until = began + Math.min(ADMISSION_WAIT_MS, (deadlineAt - began) / 4);
  while (!signal.aborted) {
    const remaining = until - performance.now();
    if (remaining > 0) {
      try {
        await waitForRetry(Math.min(ADMISSION_POLL_MS, remaining), signal);
      } catch {
        return { held: stoppedFirst(request) };
      }
    }
    if (signal.aborted || performance.now() >= deadlineAt)
      return { held: stoppedFirst(request) };
    const admission = admitted(governor, key, request, true);
    if (!("held" in admission) || admission.held.code !== "local-contention")
      return admission;
    if (remaining <= 0 || performance.now() >= until) return admission;
  }
  return { held: stoppedFirst(request) };
}

/** Record what the destination's answer says of its hold: a 429 holds it, any other answer, a failure included, ends the refusals in a row. */
function observeHold(
  governor: BudgetGovernor,
  key: string,
  at: number,
  failure: OutboundFailure | null,
  useFallbackFloor = false,
): OutboundFailure | null {
  if (failure?.code !== "rate-limited") {
    governor.observe(key, {}, at, null);
    return failure;
  }
  governor.observe(
    key,
    {
      ...(failure.until === undefined ? {} : { limitedUntil: failure.until }),
      ...(failure.until === undefined || useFallbackFloor
        ? { unnamedRefusal: UNNAMED_WAIT }
        : {}),
      why: failure.reason,
    },
    at,
    null,
  );
  const held = governor.heldUntil?.(key);
  // The deadline the next call on this machine is refused by. A governor
  // that cannot render its hold still recorded the fallback floor above,
  // so a signed retry is never answered as a hold shorter than the one
  // the record keeps.
  const until =
    held !== undefined
      ? held
      : useFallbackFloor
        ? Math.max(failure.until ?? 0, at + UNNAMED_WAIT.floorMs)
        : (failure.until ?? null);
  return until === null ? failure : { ...failure, until };
}

/** What `fetch` is handed: the method (a post unless named), the headers and the body, never following a redirect. */
function requestInit(request: HttpRequest, signal: AbortSignal): RequestInit {
  return {
    method: request.method ?? "POST",
    keepalive: request.method === "GET",
    headers: request.headers ?? {},
    body: request.body ?? null,
    redirect: "manual",
    signal,
  };
}

/** Send once, never throwing: the answer, or the failure's class. */
async function sendOnce<T>(
  request: HttpRequest,
  exchange: HttpExchange<T>,
  deadline: AbortSignal,
  signal: AbortSignal,
  timeoutMs: number,
  deadlineAt: number,
): Promise<HttpResult<T>> {
  const refused = notSendable(request, exchange.address);
  if (refused !== null) return unsent(refused);
  if (signal.aborted) return unsent(stoppedFirst(request));
  const admission = await admittedOnce(request, exchange, signal, deadlineAt);
  if (admission.refused !== null) return admission.refused;
  if (signal.aborted) return unsent(stoppedFirst(request));
  const checking = beforeSend(request, signal);
  const preSend = checking instanceof Promise ? await checking : checking;
  if (preSend !== null) return preSend;
  if (signal.aborted) return unsent(stoppedFirst(request));
  const began = currentMs();
  let failure: OutboundFailure | null = null;
  try {
    const response = await (request.fetchImpl ?? fetch)(
      request.url,
      requestInit(request, signal),
    );
    const tookMs = currentMs() - began;
    const answer = await exchange.read(response, tookMs);
    failure = observeHold(
      admission.governor,
      admission.key,
      admission.at,
      answer.ok ? null : answer.failure,
      exchange.useFallbackFloor,
    );
    return failure === null ? answer : { ok: false, failure };
  } catch (error) {
    failure = thrownFailure(request, error, signal, deadline, timeoutMs);
    return { ok: false, failure };
  } finally {
    record(request, admission.key, 1, currentMs() - began, failure);
  }
}

/** The budget the request was admitted to, or the refusal it answers, whose ledger row is already written. */
interface Admission {
  governor: BudgetGovernor;
  key: string;
  at: number;
  refused: HttpResult<never> | null;
}

/** Admit the request to its budget, waiting out a held local lock within the deadline. */
async function admittedOnce(
  request: HttpRequest,
  exchange: HttpExchange<unknown>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<Admission> {
  const nonblocking = exchange.unansweredScope !== undefined;
  const governor = request.governor ?? machineGovernor(nonblocking);
  const key = credentialKey(request.system, exchange.budgetAddress);
  const began = performance.now();
  let admission = admitted(governor, key, request, nonblocking);
  if ("held" in admission && admission.held.code === "local-contention")
    admission = await retryAdmission(
      governor,
      key,
      request,
      signal,
      deadlineAt,
    );
  if ("held" in admission) {
    record(request, key, 0, performance.now() - began, admission.held);
    return { governor, key, at: began, refused: unsent(admission.held) };
  }
  return { governor, key, at: admission.at, refused: null };
}

/** A synchronous decision stays in the same turn as the send. */
function beforeSend(
  request: HttpRequest,
  signal: AbortSignal,
): HttpResult<never> | null | Promise<HttpResult<never> | null> {
  try {
    const answer = request.beforeSend?.(signal) ?? null;
    if (answer !== null && "then" in answer)
      return waitForBeforeSend(answer, signal).catch((error) =>
        brokenBeforeSend(request, error),
      );
    return answer === null ? null : unsent(answer);
  } catch (error) {
    return brokenBeforeSend(request, error);
  }
}

/** An asynchronous check can never keep the exchange past its abort. */
async function waitForBeforeSend(
  answer: Promise<OutboundFailure | null>,
  signal: AbortSignal,
): Promise<HttpResult<never> | null> {
  const stopped = whenAborted(signal);
  try {
    const refused = await Promise.race([answer, stopped]);
    return refused === STOPPED || refused === null ? null : unsent(refused);
  } finally {
    stopped.release();
  }
}

/** Report the error's name only. Its message may contain the address. */
function brokenBeforeSend(
  request: HttpRequest,
  error: unknown,
): HttpResult<never> {
  return unsent(
    outboundFailure(
      "invalid",
      `${request.destination} was not sent: its pre-send check failed (${errorName(error)})`,
    ),
  );
}

const STOPPED = Symbol("stopped");

/** A promise that answers `STOPPED` when `signal` aborts, and how to stop listening. */
function whenAborted(signal: AbortSignal): Promise<typeof STOPPED> & {
  release(): void;
} {
  let off: (() => void) | null = null;
  const stopped = new Promise<typeof STOPPED>((resolve) => {
    if (signal.aborted) {
      resolve(STOPPED);
      return;
    }
    const onAbort = (): void => resolve(STOPPED);
    signal.addEventListener("abort", onAbort, { once: true });
    off = () => signal.removeEventListener("abort", onAbort);
  });
  return Object.assign(stopped, { release: () => off?.() });
}

/** One ledger row: `requests` that left (none when the hold refused it). */
function record(
  request: HttpRequest,
  key: string,
  requests: number,
  durationMs: number,
  failure: OutboundFailure | null,
): void {
  recordCall({
    system: request.system,
    credential: key,
    operation: request.operation,
    requests,
    cost: requests,
    unit: "requests",
    durationMs,
    failure: failure?.code ?? null,
  });
}

/**
 * Send `request` once, within its deadline, recorded in the ledger and
 * subject to the run's hold. Never throws: every failure is one of the
 * closed classes, its reason naming `destination` and never the address.
 */
export async function sendHttp(request: HttpRequest): Promise<HttpOutcome> {
  return exchangeHttp(request, {
    address: httpAddress,
    budgetAddress: request.url,
    async read(response, tookMs) {
      discard(response);
      const failure = answerFailure(request, response, tookMs);
      return failure === null
        ? ok({ status: response.status, tookMs })
        : { ok: false, failure };
    },
  });
}

/**
 * Read once from `request.url` (a `GET` unless the request names another
 * method), within its deadline, recorded in the ledger and held in the
 * budget record under `budgetAddress`, a value that names the credential the
 * request carries without being it (an account's identity). `read` turns the
 * answer into the caller's value or one of the closed classes; it may use
 * `answerFailure` for the statuses it does not read itself. Never throws.
 */
export function readHttp<T>(
  request: HttpRequest,
  budgetAddress: string,
  read: (response: Response, tookMs: number) => Promise<HttpResult<T>>,
): Promise<HttpResult<T>> {
  return exchangeHttp(
    { ...request, method: request.method ?? "GET" },
    { address: httpAddress, budgetAddress, read },
  );
}

async function exchangeHttp<T>(
  request: HttpRequest,
  exchange: HttpExchange<T>,
): Promise<HttpResult<T>> {
  // The deadline starts before the hold's wait, so it bounds the whole call.
  const timeoutMs = Math.max(1, request.timeoutMs);
  const deadlineAt = performance.now() + timeoutMs;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any(
    request.signal === undefined ? [deadline] : [deadline, request.signal],
  );
  try {
    return await guarded<HttpResult<T>>(
      // Independent reads within a service can hold separately while sharing its budget.
      credentialKey(
        request.system,
        exchange.unansweredScope === undefined
          ? exchange.budgetAddress
          : JSON.stringify([exchange.budgetAddress, exchange.unansweredScope]),
      ),
      () =>
        sendOnce(request, exchange, deadline, signal, timeoutMs, deadlineAt),
      // A signed refusal that names its retry time is the system answering
      // (busy, not down), so it does not hold the system for the run.
      (answer) =>
        answer.ok || answer.failure.retryAfterMs !== undefined
          ? null
          : answer.failure,
      (held) => unsent(held),
      signal,
      (answer) => !answer.ok && answer.unsent === true,
    );
  } catch {
    // The hold's wait for another request's probe ends with the signal's reason.
    return unsent(stoppedFirst(request));
  }
}

/** The failure of a request stopped before it was sent. */
function stoppedFirst(request: HttpRequest): OutboundFailure {
  return outboundFailure(
    "unreachable",
    `${request.destination} was not sent: the request was stopped first`,
  );
}
