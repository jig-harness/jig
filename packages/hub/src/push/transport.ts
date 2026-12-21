// Scope: governed Web Push outbound HTTP transport (ADR-0021).
// Resolves and pins the push service destination IP immediately before every
// send, rejects loopback/private/link-local/metadata addresses, connects TLS
// directly to the pinned IP with SNI verification (no second DNS lookup), never
// follows redirects, enforces strict deadlines, and routes every send through
// the Hub's circuit breaker and hourly outbound budget.
import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { createMemoryBreakerStore } from "../adapters/memory-breaker-store.ts";
import { createWindowBudget } from "../adapters/window-budget.ts";
import type {
  BreakerRegistry,
  KeyRegistration,
} from "../core/breaker-registry.ts";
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
import {
  type DnsLookup,
  type PinEndpointResult,
  resolveAndPinPushEndpoint,
} from "./egress.ts";

const DEFAULT_DEADLINE_MS = 10_000;
const PUSH_TTL_SECONDS = 86_400;
const MAX_RETRY_AFTER_MS = 3_600_000;
const MAX_ORIGINS = 64;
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
  readonly signal: AbortSignal;
}

export interface RawPushResponse {
  readonly status: number;
  readonly retryAfterHeader: string | null;
}

export type RawPushSender = (req: RawPushRequest) => Promise<RawPushResponse>;

export type PushSendOutcome =
  | { readonly kind: "delivered" }
  /** 404 or 410 from the push service: subscription is gone and must be deleted. */
  | { readonly kind: "gone" }
  /** 429 or local budget wait: defer delivery without tripping the breaker. */
  | { readonly kind: "rate-limited"; readonly retryAtMs: number }
  /** Egress refusal, redirect, or permanent 4xx rejection. */
  | { readonly kind: "refused"; readonly reason: string }
  /** 5xx, timeout, unreachable, or open circuit breaker. */
  | { readonly kind: "transient"; readonly retryAtMs: number | null };

export interface PushTransportOptions {
  readonly clock: HubClock;
  readonly recoveryEpoch: number;
  readonly instanceId: string;
  readonly lookup?: DnsLookup;
  readonly sendRaw?: RawPushSender;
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

function parseRetryAfterMs(
  header: string | null,
  nowMs: number,
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d{1,10}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return nowMs + Math.min(MAX_RETRY_AFTER_MS, Math.trunc(seconds * 1_000));
    }
  }
  const dateMs = parseHttpDateMs(trimmed);
  if (dateMs !== null && dateMs > nowMs) {
    return nowMs + Math.min(MAX_RETRY_AFTER_MS, Math.trunc(dateMs - nowMs));
  }
  return null;
}

function defaultSendRaw(tlsCaForTest?: string | Buffer): RawPushSender {
  return ({ pinned, body, authorization, ttlSeconds, signal }) =>
    new Promise<RawPushResponse>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const req = httpsRequest(
        {
          host: pinned.hostname,
          port: pinned.port,
          path: `${pinned.url.pathname}${pinned.url.search}`,
          method: "POST",
          headers: {
            Host: pinned.url.host,
            Authorization: authorization,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "Content-Length": String(body.byteLength),
            TTL: String(ttlSeconds),
            Urgency: "normal",
            "User-Agent": "jig-hub",
          },
          // Connect directly to the already-validated pinned IP so a second
          // DNS resolution (DNS rebinding TOCTOU) can never occur, while still
          // verifying the TLS certificate against the URL's hostname via SNI.
          createConnection: () =>
            tlsConnect({
              host: pinned.address,
              port: pinned.port,
              servername: pinned.hostname,
              rejectUnauthorized: true,
              ...(tlsCaForTest ? { ca: tlsCaForTest } : {}),
            }),
        },
        (res) => {
          const status = res.statusCode ?? 502;
          const retryRaw = res.headers["retry-after"];
          const retryAfterHeader = Array.isArray(retryRaw)
            ? (retryRaw[0] ?? null)
            : (retryRaw ?? null);
          // Drain/discard response body without buffering arbitrary bytes.
          res.resume();
          resolve({ status, retryAfterHeader });
        },
      );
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
      req.end(body);
    });
}

type InternalReply = { readonly kind: "delivered" | "gone" | "redirect" };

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

class BoundedOriginRegistry implements BreakerRegistry {
  readonly #entries = new Map<string, KeyRegistration>();

  ensure(origin: string): string {
    const key = `push:${origin}`;
    const existing = this.#entries.get(key);
    if (existing) {
      // Touch LRU order.
      this.#entries.delete(key);
      this.#entries.set(key, existing);
      return key;
    }
    if (this.#entries.size >= MAX_ORIGINS) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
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

  get(key: string): KeyRegistration | undefined {
    return this.#entries.get(key);
  }

  list(): readonly KeyRegistration[] {
    return [...this.#entries.values()];
  }
}

/** Per-endpoint sliding-hour counter so one chatty device cannot starve others. */
class EndpointRateLimiter {
  readonly #windows = new Map<string, { hour: number; count: number }>();

  admit(endpoint: string, nowMs: number): number | null {
    const hour = Math.floor(nowMs / 3_600_000);
    const current = this.#windows.get(endpoint);
    if (!current || current.hour !== hour) {
      if (this.#windows.size > 1024) this.#windows.clear();
      this.#windows.set(endpoint, { hour, count: 1 });
      return null;
    }
    if (current.count >= PER_ENDPOINT_HOUR_LIMIT) {
      return (hour + 1) * 3_600_000;
    }
    current.count += 1;
    return null;
  }
}

export interface PushTransport {
  send(input: {
    readonly endpoint: string;
    readonly body: Buffer;
    readonly authorization: string;
    readonly signal?: AbortSignal;
  }): Promise<PushSendOutcome>;
}

function mapSuccess(reply: InternalReply): PushSendOutcome {
  if (reply.kind === "gone") return { kind: "gone" };
  if (reply.kind === "redirect")
    return { kind: "refused", reason: "redirect-forbidden" };
  return { kind: "delivered" };
}

function mapCallFailure(
  code: string,
  waitMs: number | null,
  nowMs: number,
): PushSendOutcome {
  if (code === "quota-wait" || code === "budget-exhausted") {
    return { kind: "rate-limited", retryAtMs: nowMs + (waitMs ?? 60_000) };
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
  const registry = new BoundedOriginRegistry();
  const trust = createTimeTrust(clock, TIME_TRUST);
  const store = createMemoryBreakerStore({
    recoveryEpoch: options.recoveryEpoch,
  });
  const budget = createWindowBudget({
    clock,
    trust,
    perHour: { [PUSH_BUDGET_KEY]: PER_HUB_HOUR_LIMIT },
  });
  const governed: GovernedDependencies = {
    clock,
    store,
    budget,
    registry,
    trust,
  };
  const endpointLimiter = new EndpointRateLimiter();

  async function executeRaw(
    pinned: Extract<PinEndpointResult, { ok: true }>,
    body: Buffer,
    authorization: string,
    deadline: Deadline,
  ): Promise<SendResult<InternalReply>> {
    const signals = [
      deadline.signal,
      options.stopping,
      AbortSignal.timeout(Math.max(1, Math.ceil(deadline.remainingMs()))),
    ].filter((s): s is AbortSignal => s !== undefined);
    try {
      const response = await sendRaw({
        pinned,
        body,
        authorization,
        ttlSeconds: PUSH_TTL_SECONDS,
        signal: AbortSignal.any(signals),
      });
      return classifyResponse(response, clock.wallMs());
    } catch {
      return deadline.expired() || options.stopping?.aborted
        ? { kind: "refused", code: "cancelled" }
        : { kind: "remote-failure", cause: "unreachable", exhausted: true };
    }
  }

  async function probeAndSend(
    key: string,
    pinned: Extract<PinEndpointResult, { ok: true }>,
    body: Buffer,
    authorization: string,
    signal: AbortSignal | undefined,
  ): Promise<PushSendOutcome> {
    let observed: SendResult<InternalReply> | undefined;
    const probed = await runProbe(governed, {
      key,
      budgetKey: PUSH_BUDGET_KEY,
      owner: instanceId,
      requestId: randomUUID(),
      coordinatorFence: 1,
      currentFence: () => 1,
      cost: 1,
      ...(signal ? { signal } : {}),
      send: async ({ deadline }): Promise<ProbeSend> => {
        observed = await executeRaw(pinned, body, authorization, deadline);
        if (observed.kind === "success") return { kind: "success" };
        if (observed.kind === "remote-failure")
          return { kind: "remote-failure", cause: observed.cause };
        return observed.code === "cancelled"
          ? { kind: "cancelled" }
          : { kind: "success" };
      },
    });
    if (!probed.ok)
      return { kind: "transient", retryAtMs: clock.wallMs() + BACKOFF.baseMs };
    if (observed?.kind === "success") return mapSuccess(observed.value);
    if (observed?.kind === "refused" && observed.code === "quota-wait") {
      return {
        kind: "rate-limited",
        retryAtMs: observed.resetAtMs ?? clock.wallMs() + 60_000,
      };
    }
    return { kind: "transient", retryAtMs: clock.wallMs() + BACKOFF.baseMs };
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

  return {
    async send({ endpoint, body, authorization, signal }) {
      if (options.stopping?.aborted || signal?.aborted) {
        return { kind: "transient", retryAtMs: null };
      }
      const pinned = await resolveAndPinPushEndpoint(endpoint, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
        ...(options.allowUnsafeLocalForTest
          ? { allowUnsafeLocalForTest: true }
          : {}),
      });
      if (!pinned.ok) return { kind: "refused", reason: pinned.reason };
      const endpointWait = endpointLimiter.admit(endpoint, clock.wallMs());
      if (endpointWait !== null)
        return { kind: "rate-limited", retryAtMs: endpointWait };

      const key = registry.ensure(pinned.origin);
      const outcome = await governedCall(governed, {
        key,
        budgetKey: PUSH_BUDGET_KEY,
        cost: 1,
        deadline: makeDeadline(signal),
        requestId: randomUUID(),
        send: ({ deadline }) =>
          executeRaw(pinned, body, authorization, deadline),
      });
      if (outcome.ok) return mapSuccess(outcome.value);
      const { code, held, waitMs } = outcome.failure;
      if (held && waitMs === 0)
        return await probeAndSend(key, pinned, body, authorization, signal);
      return mapCallFailure(code, waitMs, clock.wallMs());
    },
  };
}
