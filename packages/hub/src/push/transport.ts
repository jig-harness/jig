// Scope: governed Web Push outbound HTTP transport (ADR-0021).
// Resolves and pins the push service destination IP immediately before every
// send under a strict deadline, enforces push-service host policy and private/
// loopback/link-local/metadata IP blocking, connects TLS directly to the pinned
// IP with SNI verification (no second DNS lookup), never follows redirects,
// re-checks live authorization immediately before the socket write, and routes
// every send through a bounded per-origin circuit breaker and hourly budget.
import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { createWindowBudget } from "../adapters/window-budget.ts";
import { type BreakerRecord, initialRecord } from "../core/breaker.ts";
import type {
  BreakerRegistry,
  KeyRegistration,
} from "../core/breaker-registry.ts";
import type { BreakerStore } from "../core/breaker-store.ts";
import {
  createTimeTrust,
  type Deadline,
  type HubClock,
  startDeadline,
} from "../core/clock.ts";
import {
  governedCall,
  type GovernedDependencies,
  type ProbeSend,
  runProbe,
  type SendResult,
} from "../core/governed-call.ts";
import { ok } from "../core/outcome.ts";
import {
  canonicalPushEndpoint,
  type DnsLookup,
  type PinEndpointResult,
  resolveAndPinPushEndpoint,
} from "./egress.ts";

const DEFAULT_DEADLINE_MS = 10_000;
const DNS_LOOKUP_CAP_MS = 5_000;
const PUSH_TTL_SECONDS = 86_400;
const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 3_600_000;
const MAX_ORIGINS = 64;
const MAX_ENDPOINT_LIMITER_KEYS = 1_024;
const PUSH_BUDGET_KEY = "web-push";
const PER_HUB_HOUR_LIMIT = 1_200;
const PER_ENDPOINT_HOUR_LIMIT = 60;
const BACKOFF = { baseMs: 30_000, capMs: 900_000 } as const;
const PROBE_LEASE_MS = 15_000;
const TIME_TRUST = { acceptedSkewMs: 5_000, settleMs: 60_000 } as const;

export interface RawPushRequest {
  readonly pinned: Extract<PinEndpointResult, { ok: true }>;
  readonly body: Buffer;
  readonly authorization: string;
  readonly ttlSeconds: number;
  readonly topic?: string;
  readonly signal: AbortSignal;
}

export interface RawPushResponse {
  readonly status: number;
  readonly retryAfterHeader: string | null;
}

export type RawPushSender = (req: RawPushRequest) => Promise<RawPushResponse>;

export type RawPushProber = (req: {
  readonly pinned: Extract<PinEndpointResult, { ok: true }>;
  readonly signal: AbortSignal;
}) => Promise<number>;

export type PushSendOutcome =
  | { readonly kind: "delivered" }
  /** 404 or 410 from the push service: subscription is gone and must be deleted. */
  | { readonly kind: "gone" }
  /** Remote 429: honor Retry-After without tripping the breaker. */
  | { readonly kind: "rate-limited"; readonly retryAtMs: number }
  /** Local quota wait or open circuit breaker: zero bytes sent, do not penalize device. */
  | { readonly kind: "held"; readonly retryAtMs: number }
  /** Pre-write authorization or shutdown cancelled the send before any socket write. */
  | { readonly kind: "aborted" }
  /** Deadline elapsed after the POST started; remote receipt is uncertain. */
  | { readonly kind: "uncertain"; readonly retryAtMs: number }
  /** Egress refusal, redirect, or permanent 4xx rejection. */
  | { readonly kind: "refused"; readonly reason: string }
  /** 5xx or unreachable before a confirmed reply. */
  | { readonly kind: "transient"; readonly retryAtMs: number | null };

export interface PushTransportOptions {
  readonly clock: HubClock;
  readonly recoveryEpoch: number;
  readonly instanceId: string;
  readonly lookup?: DnsLookup;
  readonly allowedHosts?: readonly string[];
  readonly isReady?: () => Promise<boolean>;
  readonly sendRaw?: RawPushSender;
  readonly probeRaw?: RawPushProber;
  readonly deadlineMs?: number;
  readonly stopping?: AbortSignal;
  /** Test-only hook for local fake TLS servers with custom CA or loopback port. */
  readonly allowUnsafeLocalForTest?: boolean;
  readonly tlsCaForTest?: string | Buffer;
}

const HTTP_MONTHS: Readonly<Record<string, number>> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

function parseHttpDateMs(value: string): number | null {
  const m =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(
      value,
    );
  if (!m) return null;
  const month = HTTP_MONTHS[m[2] ?? ""];
  if (!month) return null;
  const iso = `${m[3]}-${String(month).padStart(2, "0")}-${m[1]}T${m[4]}:${m[5]}:${m[6]}Z`;
  let epochMs: number | null = null;
  try {
    epochMs = Temporal.Instant.from(iso).epochMilliseconds;
  } catch (error) {
    void error;
  }
  return epochMs;
}

function clampRetryDelay(delayMs: number): number {
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, delayMs));
}

export function parseRetryAfterMs(
  header: string | null,
  nowMs: number,
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d{1,10}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return nowMs + clampRetryDelay(Math.trunc(seconds * 1_000));
    }
  }
  const dateMs = parseHttpDateMs(trimmed);
  if (dateMs !== null && dateMs > nowMs) {
    return nowMs + clampRetryDelay(Math.trunc(dateMs - nowMs));
  }
  return null;
}

export function pinnedTlsSocket(
  pinned: Extract<PinEndpointResult, { ok: true }>,
  tlsCaForTest?: string | Buffer,
) {
  // Connect directly to the already-validated pinned IP so a second DNS
  // resolution (DNS rebinding TOCTOU) can never occur, while still verifying
  // the TLS certificate against the URL's hostname via SNI.
  return tlsConnect({
    host: pinned.address,
    port: pinned.port,
    servername: pinned.hostname,
    rejectUnauthorized: true,
    ...(tlsCaForTest ? { ca: tlsCaForTest } : {}),
  });
}

export function bindRequestAbort(
  req: ReturnType<typeof httpsRequest>,
  signal: AbortSignal,
  reject: (reason?: unknown) => void,
): void {
  const onAbort = () => {
    req.destroy(new DOMException("Aborted", "AbortError"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  req.on("error", (error) => {
    signal.removeEventListener("abort", onAbort);
    reject(error);
  });
  req.on("close", () => {
    signal.removeEventListener("abort", onAbort);
  });
}

function defaultSendRaw(tlsCaForTest?: string | Buffer): RawPushSender {
  return ({ pinned, body, authorization, ttlSeconds, topic, signal }) =>
    new Promise<RawPushResponse>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const headers: Record<string, string> = {
        Host: pinned.url.host,
        Authorization: authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "Content-Length": String(body.byteLength),
        TTL: String(ttlSeconds),
        Urgency: "normal",
        "User-Agent": "jig-hub",
        ...(topic ? { Topic: topic } : {}),
      };
      const req = httpsRequest(
        {
          host: pinned.hostname,
          port: pinned.port,
          path: `${pinned.url.pathname}${pinned.url.search}`,
          method: "POST",
          headers,
          createConnection: () => pinnedTlsSocket(pinned, tlsCaForTest),
        },
        (res) => {
          const status = res.statusCode ?? 502;
          const retryRaw = res.headers["retry-after"];
          const retryAfterHeader = Array.isArray(retryRaw)
            ? (retryRaw[0] ?? null)
            : (retryRaw ?? null);
          // Close response immediately once status and headers are read so
          // slow response bodies cannot hold sockets beyond worker slots.
          res.destroy();
          resolve({ status, retryAfterHeader });
        },
      );
      bindRequestAbort(req, signal, reject);
      req.end(body);
    });
}

/** Read-only HEAD reachability probe used to close an open origin breaker
 * without sending a mutating push POST. */
function defaultProbeRaw(tlsCaForTest?: string | Buffer): RawPushProber {
  return ({ pinned, signal }) =>
    new Promise<number>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const req = httpsRequest(
        {
          host: pinned.hostname,
          port: pinned.port,
          path: "/",
          method: "HEAD",
          headers: { Host: pinned.url.host, "User-Agent": "jig-hub" },
          createConnection: () => pinnedTlsSocket(pinned, tlsCaForTest),
        },
        (res) => {
          const status = res.statusCode ?? 502;
          res.destroy();
          resolve(status);
        },
      );
      bindRequestAbort(req, signal, reject);
      req.end();
    });
}

type InternalReply = {
  readonly kind: "delivered" | "gone" | "redirect" | "aborted" | "uncertain";
};

function classifyResponse(
  response: RawPushResponse,
  nowMs: number,
): SendResult<InternalReply> {
  const { status, retryAfterHeader } = response;
  if (status >= 200 && status < 300) {
    return { kind: "success", value: { kind: "delivered" } };
  }
  if (status === 404 || status === 410) {
    // One expired browser subscription must never trip the push-service breaker.
    return { kind: "success", value: { kind: "gone" } };
  }
  if (status >= 300 && status < 400) {
    // Redirects are strictly forbidden and never followed.
    return { kind: "success", value: { kind: "redirect" } };
  }
  if (status === 429) {
    const resetAtMs =
      parseRetryAfterMs(retryAfterHeader, nowMs) ?? nowMs + 60_000;
    return { kind: "refused", code: "quota-wait", resetAtMs };
  }
  if (status >= 500) {
    return { kind: "remote-failure", cause: "server-fault", exhausted: true };
  }
  return { kind: "refused", code: "invalid-reply" };
}

/** Bounds both origin registrations AND their breaker state together at 64 origins. */
class BoundedOriginBreaker {
  readonly #entries = new Map<string, KeyRegistration>();
  readonly #records = new Map<string, BreakerRecord>();
  readonly #recoveryEpoch: number;

  readonly registry: BreakerRegistry;
  readonly store: BreakerStore;

  constructor(recoveryEpoch: number) {
    this.#recoveryEpoch = recoveryEpoch;
    this.registry = {
      get: (key) => this.#entries.get(key),
      list: () => [...this.#entries.values()],
    };
    this.store = {
      read: (key) => Promise.resolve(ok(this.#latest(key))),
      transact: (key, decide) => {
        const current = this.#latest(key);
        const decision = decide(current);
        if (decision.next !== null && this.#entries.has(key)) {
          this.#records.set(key, {
            ...decision.next,
            key,
            revision: current.revision + 1,
          });
        }
        return Promise.resolve(ok(decision.answer));
      },
    };
  }

  #latest(key: string): BreakerRecord {
    return this.#records.get(key) ?? initialRecord(key, this.#recoveryEpoch);
  }

  ensure(origin: string): string {
    const key = `push:${origin}`;
    const existing = this.#entries.get(key);
    if (existing) {
      this.#entries.delete(key);
      this.#entries.set(key, existing);
      return key;
    }
    if (this.#entries.size >= MAX_ORIGINS) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) {
        this.#entries.delete(oldest);
        this.#records.delete(oldest);
      }
    }
    this.#entries.set(key, {
      key,
      scopeId: key,
      destination: origin,
      safeCheck: true,
      backoff: BACKOFF,
      probeLeaseMs: PROBE_LEASE_MS,
    });
    return key;
  }
}

/** Per-endpoint sliding-hour counter keyed by canonical endpoint URL. */
class EndpointRateLimiter {
  readonly #windows = new Map<string, { hour: number; count: number }>();

  admit(canonicalEndpoint: string, nowMs: number): number | null {
    const hour = Math.floor(nowMs / 3_600_000);
    const nextHourMs = (hour + 1) * 3_600_000;
    const current = this.#windows.get(canonicalEndpoint);
    if (current && current.hour === hour) {
      if (current.count >= PER_ENDPOINT_HOUR_LIMIT) return nextHourMs;
      current.count += 1;
      return null;
    }
    if (this.#windows.size >= MAX_ENDPOINT_LIMITER_KEYS) {
      for (const [key, entry] of this.#windows) {
        if (entry.hour !== hour) this.#windows.delete(key);
      }
      if (this.#windows.size >= MAX_ENDPOINT_LIMITER_KEYS) return nextHourMs;
    }
    this.#windows.set(canonicalEndpoint, { hour, count: 1 });
    return null;
  }
}

export interface PushTransport {
  send(input: {
    readonly endpoint: string;
    readonly body: Buffer;
    readonly authorization: string;
    readonly topic?: string;
    readonly signal?: AbortSignal;
    /** Shutdown fences new writes while dispatched requests keep their deadline. */
    readonly stopBeforeWrite?: AbortSignal;
    /** Re-checked immediately before the outbound socket write (after DNS and
     * governed admission). Returning false aborts with zero bytes written. */
    readonly authorizeBeforeWrite?: () => Promise<boolean> | boolean;
    /** Called once the transport has taken the send for its outbound write. */
    readonly onDispatch?: () => void;
  }): Promise<PushSendOutcome>;
}

function mapSuccess(reply: InternalReply, nowMs: number): PushSendOutcome {
  switch (reply.kind) {
    case "gone":
      return { kind: "gone" };
    case "redirect":
      return { kind: "refused", reason: "redirect-forbidden" };
    case "aborted":
      return { kind: "aborted" };
    case "uncertain":
      return { kind: "uncertain", retryAtMs: nowMs + BACKOFF.baseMs };
    case "delivered":
      return { kind: "delivered" };
  }
}

function mapCallFailure(
  code: string,
  held: boolean,
  waitMs: number | null,
  nowMs: number,
): PushSendOutcome {
  if (code === "quota-wait") {
    return { kind: "rate-limited", retryAtMs: nowMs + (waitMs ?? 60_000) };
  }
  if (held || code === "budget-exhausted") {
    return {
      kind: "held",
      retryAtMs: nowMs + Math.max(MIN_RETRY_AFTER_MS, waitMs ?? BACKOFF.baseMs),
    };
  }
  if (code === "invalid-reply" || code === "access-missing") {
    return { kind: "refused", reason: code };
  }
  return {
    kind: "transient",
    retryAtMs: waitMs !== null ? nowMs + waitMs : null,
  };
}

export function createPushTransport(
  options: PushTransportOptions,
): PushTransport {
  const { clock, instanceId } = options;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const sendRaw = options.sendRaw ?? defaultSendRaw(options.tlsCaForTest);
  const probeRaw = options.probeRaw ?? defaultProbeRaw(options.tlsCaForTest);
  const origins = new BoundedOriginBreaker(options.recoveryEpoch);
  const trust = createTimeTrust(clock, TIME_TRUST);
  const budget = createWindowBudget({
    clock,
    trust,
    perHour: { [PUSH_BUDGET_KEY]: PER_HUB_HOUR_LIMIT },
  });
  const governed: GovernedDependencies = {
    clock,
    store: origins.store,
    budget,
    registry: origins.registry,
    trust,
  };
  const endpointLimiter = new EndpointRateLimiter();

  function attemptSignal(deadline: Deadline): AbortSignal {
    const signals = [
      deadline.signal,
      options.stopping,
      AbortSignal.timeout(Math.max(1, Math.ceil(deadline.remainingMs()))),
    ].filter((s): s is AbortSignal => s !== undefined);
    return AbortSignal.any(signals);
  }

  async function executeRaw(
    pinned: Extract<PinEndpointResult, { ok: true }>,
    body: Buffer,
    authorization: string,
    topic: string | undefined,
    deadline: Deadline,
    authorizeBeforeWrite: (() => Promise<boolean> | boolean) | undefined,
    stopBeforeWrite: AbortSignal | undefined,
    onDispatch: () => void,
  ): Promise<SendResult<InternalReply>> {
    if (options.stopping?.aborted || deadline.expired()) {
      return { kind: "success", value: { kind: "aborted" } };
    }
    if (options.isReady && !(await options.isReady())) {
      return { kind: "success", value: { kind: "aborted" } };
    }
    // The caller's last look. What changes in a later wait would still be sent.
    if (authorizeBeforeWrite && !(await authorizeBeforeWrite())) {
      return { kind: "success", value: { kind: "aborted" } };
    }
    if (stopBeforeWrite?.aborted || deadline.expired()) {
      return { kind: "success", value: { kind: "aborted" } };
    }
    try {
      onDispatch();
      const response = await sendRaw({
        pinned,
        body,
        authorization,
        ttlSeconds: PUSH_TTL_SECONDS,
        ...(topic ? { topic } : {}),
        signal: attemptSignal(deadline),
      });
      return classifyResponse(response, clock.wallMs());
    } catch {
      if (options.stopping?.aborted) {
        return { kind: "success", value: { kind: "aborted" } };
      }
      if (deadline.expired()) {
        // The POST was already dispatched when the deadline expired; remote
        // receipt is uncertain rather than a definite pre-write failure.
        return { kind: "success", value: { kind: "uncertain" } };
      }
      return { kind: "remote-failure", cause: "unreachable", exhausted: true };
    }
  }

  async function runReadOnlyProbe(
    key: string,
    pinned: Extract<PinEndpointResult, { ok: true }>,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let fenceReady = options.isReady ? await options.isReady() : true;
    if (!fenceReady) return false;
    const probed = await runProbe(governed, {
      key,
      budgetKey: PUSH_BUDGET_KEY,
      owner: instanceId,
      requestId: randomUUID(),
      coordinatorFence: 1,
      currentFence: () => (fenceReady ? 1 : 0),
      cost: 1,
      ...(signal ? { signal } : {}),
      send: async ({ deadline }): Promise<ProbeSend> => {
        if (options.isReady && !(await options.isReady())) {
          fenceReady = false;
          return { kind: "cancelled" };
        }
        try {
          const status = await probeRaw({
            pinned,
            signal: attemptSignal(deadline),
          });
          return status >= 500
            ? { kind: "remote-failure", cause: "server-fault" }
            : { kind: "success" };
        } catch {
          return deadline.expired() || options.stopping?.aborted
            ? { kind: "cancelled" }
            : { kind: "remote-failure", cause: "unreachable" };
        }
      },
    });
    return probed.ok;
  }

  function makeDeadline(signal?: AbortSignal): Deadline {
    const signals = [signal, options.stopping].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    return startDeadline(clock, {
      allowancesMs: [deadlineMs],
      ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
    });
  }

  function pinFailureOutcome(reason: string): PushSendOutcome {
    if (reason === "dns-aborted") return { kind: "aborted" };
    if (reason === "dns-timeout") {
      return { kind: "transient", retryAtMs: clock.wallMs() + BACKOFF.baseMs };
    }
    return { kind: "refused", reason };
  }

  function mapFailureWithDispatch(
    failure: {
      readonly code: string;
      readonly held: boolean;
      readonly waitMs: number | null;
    },
    dispatched: boolean,
  ): PushSendOutcome {
    const nowMs = clock.wallMs();
    const isDeadline =
      failure.code === "deadline-passed" || failure.code === "cancelled";
    if (dispatched && isDeadline && !options.stopping?.aborted) {
      return { kind: "uncertain", retryAtMs: nowMs + BACKOFF.baseMs };
    }
    return mapCallFailure(failure.code, failure.held, failure.waitMs, nowMs);
  }

  return {
    async send({
      endpoint,
      body,
      authorization,
      topic,
      signal,
      stopBeforeWrite,
      authorizeBeforeWrite,
      onDispatch,
    }) {
      if (
        options.stopping?.aborted ||
        signal?.aborted ||
        stopBeforeWrite?.aborted
      ) {
        return { kind: "aborted" };
      }
      const deadline = makeDeadline(signal);
      const pinned = await resolveAndPinPushEndpoint(endpoint, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
        ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
        timeoutMs: Math.min(
          DNS_LOOKUP_CAP_MS,
          Math.max(1, deadline.remainingMs()),
        ),
        ...(deadline.signal ? { signal: deadline.signal } : {}),
        ...(options.allowUnsafeLocalForTest
          ? { allowUnsafeLocalForTest: true }
          : {}),
      });
      if (!pinned.ok) return pinFailureOutcome(pinned.reason);

      const endpointWait = endpointLimiter.admit(
        canonicalPushEndpoint(pinned),
        clock.wallMs(),
      );
      if (endpointWait !== null) {
        return { kind: "held", retryAtMs: endpointWait };
      }

      const key = origins.ensure(pinned.origin);
      let dispatched = false;
      const attempt = () =>
        governedCall(governed, {
          key,
          budgetKey: PUSH_BUDGET_KEY,
          cost: 1,
          deadline,
          requestId: randomUUID(),
          send: ({ deadline: callDeadline }) =>
            executeRaw(
              pinned,
              body,
              authorization,
              topic,
              callDeadline,
              authorizeBeforeWrite,
              stopBeforeWrite,
              () => {
                dispatched = true;
                onDispatch?.();
              },
            ),
        });

      let outcome = await attempt();
      if (
        !outcome.ok &&
        outcome.failure.held &&
        outcome.failure.waitMs === 0 &&
        !stopBeforeWrite?.aborted &&
        (await runReadOnlyProbe(key, pinned, signal))
      ) {
        dispatched = false;
        outcome = await attempt();
      }
      return outcome.ok
        ? mapSuccess(outcome.value, clock.wallMs())
        : mapFailureWithDispatch(outcome.failure, dispatched);
    },
  };
}
