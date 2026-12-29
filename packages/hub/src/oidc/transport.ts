// Scope: the one door to the company's identity provider (ADR-0021). Every
// request is HTTPS to a public address that is checked after lookup and pinned,
// follows no redirect, reads a bounded answer, and spends the provider's own
// budget behind the provider's own circuit breaker. Nothing here quotes an
// answer, because an error text can repeat a secret.
import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { createMemoryBreakerStore } from "../adapters/memory-breaker-store.ts";
import { createWindowBudget } from "../adapters/window-budget.ts";
import { bounded } from "../core/bounded-wait.ts";
import type { KeyRegistration } from "../core/breaker-registry.ts";
import {
  createTimeTrust,
  type Deadline,
  type HubClock,
  startDeadline,
} from "../core/clock.ts";
import {
  governedCall,
  type GovernedDependencies,
  runProbe,
  type SendResult,
} from "../core/governed-call.ts";
import { failed, ok, type Outcome } from "../core/outcome.ts";
import {
  type DnsLookup,
  type PinEndpointResult,
  resolveAndPinPushEndpoint,
} from "../push/egress.ts";
import {
  bindRequestAbort,
  parseRetryAfterMs,
  pinnedTlsSocket,
} from "../push/transport.ts";

const KEY = "oidc";
const REQUESTS_PER_HOUR = 600;
const CALL_DEADLINE_MS = 10_000;
/** Shorter than the call's deadline, so a provider that hangs counts as one
 * that cannot be reached and opens the breaker. */
const ANSWER_DEADLINE_MS = 8_000;
const MAX_ANSWER_BYTES = 256 * 1_024;
const QUOTA_WAIT_MS = 60_000;
const BACKOFF = { baseMs: 30_000, capMs: 900_000 } as const;
const PROBE_LEASE_MS = 15_000;
const TIME_TRUST = { acceptedSkewMs: 5_000, settleMs: 60_000 } as const;

type Pinned = Extract<PinEndpointResult, { ok: true }>;

export interface OidcRequest {
  readonly url: string;
  /** A form to POST, with the client's credential. Without it, a plain GET. */
  readonly form?: {
    readonly body: string;
    readonly authorization: string;
  };
  /** Ends when nobody waits for the answer any more. */
  readonly signal?: AbortSignal | undefined;
}

export interface RawOidcRequest extends OidcRequest {
  readonly pinned: Pinned;
  readonly signal: AbortSignal;
}

export interface RawOidcResponse {
  readonly status: number;
  readonly retryAfterHeader: string | null;
  /** The answer's text, or null when it is longer than the Hub reads. */
  readonly body: string | null;
}

export type RawOidcSender = (
  request: RawOidcRequest,
) => Promise<RawOidcResponse>;

export type JsonObject = Readonly<Record<string, unknown>>;

export type OidcCallFailure =
  /** No answer, a held breaker, a spent budget or the provider's own quota. */
  | "provider-unavailable"
  /** Not HTTPS, a host nobody named, or an address that is not public. */
  | "address-refused"
  | "redirect-refused"
  | "answer-invalid"
  /** The provider refused this one code: the person's failure. */
  | "code-refused"
  /** The provider refused the Hub's client ID or secret: the operator's. */
  | "client-refused"
  | "request-refused";

export interface OidcTransportOptions {
  readonly clock: HubClock;
  readonly recoveryEpoch: number;
  readonly instanceId: string;
  /** The only hosts a request may go to. */
  readonly hosts: ReadonlySet<string>;
  /** What a recovery check reads: it changes nothing at the provider. */
  readonly probeUrl: string;
  /** Whether what a recovery check read shows a provider that can be used. */
  readonly probeAccepts: (answer: JsonObject) => boolean;
  readonly lookup?: DnsLookup;
  readonly sendRaw?: RawOidcSender;
  readonly stopping?: AbortSignal;
}

export interface OidcTransport {
  request(request: OidcRequest): Promise<Outcome<JsonObject, OidcCallFailure>>;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The object a text holds, or undefined for anything else. */
export function parseJsonObject(text: string): JsonObject | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  return isJsonObject(value) ? value : undefined;
}

/** Send to the pinned address over TLS checked against the URL's host. Node's
 * client follows no redirect. */
export function createRawOidcSender(
  tlsCaForTest?: string | Buffer,
): RawOidcSender {
  return ({ pinned, form, signal }) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const request = httpsRequest(
        {
          host: pinned.hostname,
          port: pinned.port,
          path: `${pinned.url.pathname}${pinned.url.search}`,
          method: form ? "POST" : "GET",
          headers: {
            Host: pinned.url.host,
            Accept: "application/json",
            "User-Agent": "jig-hub",
            ...(form
              ? {
                  Authorization: form.authorization,
                  "Content-Type": "application/x-www-form-urlencoded",
                  "Content-Length": String(Buffer.byteLength(form.body)),
                }
              : {}),
          },
          createConnection: () => pinnedTlsSocket(pinned, tlsCaForTest),
        },
        (response) => {
          const answer = (body: string | null) =>
            resolve({
              status: response.statusCode ?? 502,
              retryAfterHeader: response.headers["retry-after"] ?? null,
              body,
            });
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes > MAX_ANSWER_BYTES) {
              answer(null);
              response.destroy();
            } else chunks.push(chunk);
          });
          response.on("end", () =>
            answer(Buffer.concat(chunks).toString("utf8")),
          );
          response.on("error", reject);
          response.on("close", () =>
            reject(new DOMException("Closed early", "NetworkError")),
          );
        },
      );
      bindRequestAbort(request, signal, reject);
      request.end(form?.body);
    });
}

type Reply = Outcome<JsonObject, OidcCallFailure>;

/** What a refusal at the token endpoint means (RFC 6749, section 5.2). */
function refusalOf(error: unknown): OidcCallFailure {
  if (error === "invalid_grant") return "code-refused";
  if (error === "invalid_client" || error === "unauthorized_client")
    return "client-refused";
  return "request-refused";
}

function classify(
  { status, retryAfterHeader, body }: RawOidcResponse,
  posted: boolean,
  nowMs: number,
): SendResult<Reply> {
  const answer = body === null ? undefined : parseJsonObject(body);
  if (status >= 300 && status < 400)
    return { kind: "success", value: failed("redirect-refused") };
  const error = posted ? answer?.error : undefined;
  const refusal = refusalOf(error);
  const succeeded = status >= 200 && status < 300;
  // A named refusal is an answer, whatever its status: it opens no breaker. A
  // success that names any error is none.
  if (refusal !== "request-refused" || (succeeded && error !== undefined))
    return { kind: "success", value: failed(refusal) };
  if (succeeded)
    return {
      kind: "success",
      value: answer ? ok(answer) : failed("answer-invalid"),
    };
  if (status === 429)
    return {
      kind: "refused",
      code: "quota-wait",
      resetAtMs:
        parseRetryAfterMs(retryAfterHeader, nowMs) ?? nowMs + QUOTA_WAIT_MS,
    };
  if (status >= 500)
    return { kind: "remote-failure", cause: "server-fault", exhausted: true };
  return { kind: "success", value: failed(refusal) };
}

export function createOidcTransport(
  options: OidcTransportOptions,
): OidcTransport {
  const { clock, hosts, probeUrl, probeAccepts, stopping } = options;
  const sendRaw = options.sendRaw ?? createRawOidcSender();
  const registration: KeyRegistration = {
    key: KEY,
    scopeId: KEY,
    destination: probeUrl,
    safeCheck: true,
    backoff: BACKOFF,
    probeLeaseMs: PROBE_LEASE_MS,
  };
  const trust = createTimeTrust(clock, TIME_TRUST);
  const governed: GovernedDependencies = {
    clock,
    trust,
    store: createMemoryBreakerStore({ recoveryEpoch: options.recoveryEpoch }),
    budget: createWindowBudget({
      clock,
      trust,
      perHour: { [KEY]: REQUESTS_PER_HOUR },
    }),
    registry: {
      get: (key) => (key === KEY ? registration : undefined),
      list: () => [registration],
    },
  };
  const cancellation = stopping ? { signal: stopping } : {};
  /** A caller that leaves ends its own call. That opens no breaker. */
  const cancelledWith = (signal: AbortSignal | undefined) =>
    signal
      ? { signal: stopping ? AbortSignal.any([stopping, signal]) : signal }
      : cancellation;

  /** Check the host, look its address up, pin it and send once. */
  async function sendPinned(
    request: OidcRequest,
    signal: AbortSignal,
  ): Promise<RawOidcResponse | "address-refused"> {
    const host = URL.parse(request.url)?.hostname;
    if (host === undefined || !hosts.has(host)) return "address-refused";
    const pinned = await resolveAndPinPushEndpoint(request.url, {
      ...(options.lookup ? { lookup: options.lookup } : {}),
      allowedHosts: [host],
      anyPort: true,
      signal,
    });
    if (pinned.ok) return sendRaw({ ...request, pinned, signal });
    if (pinned.reason === "blocked-ip" || pinned.reason === "invalid-endpoint")
      return "address-refused";
    return Promise.reject(new DOMException(pinned.reason, "NetworkError"));
  }

  async function send(
    request: OidcRequest,
    deadline: Deadline,
  ): Promise<SendResult<Reply>> {
    const answerBy = startDeadline(clock, {
      allowancesMs: [ANSWER_DEADLINE_MS],
      ...(deadline.signal ? { signal: deadline.signal } : {}),
    });
    const sent = await bounded(clock, answerBy, (signal) =>
      sendPinned(request, signal),
    );
    if (sent.kind === "cancelled")
      return { kind: "refused", code: "cancelled" };
    if (sent.kind !== "done")
      return { kind: "remote-failure", cause: "unreachable", exhausted: true };
    if (sent.value === "address-refused")
      return { kind: "refused", code: "access-missing", unsent: true };
    return classify(sent.value, request.form !== undefined, clock.wallMs());
  }

  const attempt = (request: OidcRequest) =>
    governedCall(governed, {
      key: KEY,
      cost: 1,
      requestId: randomUUID(),
      deadline: startDeadline(clock, {
        allowancesMs: [CALL_DEADLINE_MS],
        ...cancelledWith(request.signal),
      }),
      send: ({ deadline }) => send(request, deadline),
    });

  /** One read of the discovery document, when the breaker's wait is over. */
  async function recovered(): Promise<boolean> {
    const probed = await runProbe(governed, {
      key: KEY,
      owner: options.instanceId,
      requestId: randomUUID(),
      coordinatorFence: 1,
      currentFence: () => 1,
      cost: 1,
      ...cancellation,
      async send({ destination, deadline }) {
        const sent = await send({ url: destination }, deadline);
        if (sent.kind === "remote-failure")
          return { kind: "remote-failure", cause: sent.cause };
        if (sent.kind === "refused") return { kind: "cancelled" };
        // An answer nobody can use is no recovery. It counts as the provider's
        // fault, so a later check asks again without an operator.
        return sent.value.ok && probeAccepts(sent.value.value)
          ? { kind: "success" }
          : { kind: "remote-failure", cause: "server-fault" };
      },
    });
    return probed.ok && probed.value.state === "closed";
  }

  return {
    async request(request) {
      let outcome = await attempt(request);
      if (
        !outcome.ok &&
        outcome.failure.held &&
        outcome.failure.waitMs === 0 &&
        (await recovered())
      )
        outcome = await attempt(request);
      if (outcome.ok) return outcome.value;
      return failed(
        outcome.failure.code === "access-missing"
          ? "address-refused"
          : "provider-unavailable",
      );
    },
  };
}
