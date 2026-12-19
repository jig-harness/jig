// Scope: outbound HTTPS Slack Incoming Webhook transport adapter for OP-EXT-01.
// Enforces TLS (with an explicit loopback-only opt-in for local fake-Slack
// tests), forbids HTTP redirects, bounds every request by the governed deadline,
// parses Retry-After into a trusted breaker floor, and never returns the secret
// webhook URL in any result or error.
import { assertReadOnlyPayload } from "../../core/chat/notify-render.ts";
import type {
  SlackWebhookSendResult,
  SlackWebhookTransport,
} from "../../core/chat/notify-types.ts";

export interface SlackWebhookTransportOptions {
  readonly fetchImpl?: typeof fetch;
  /** Allow `http://127.0.0.1` / `http://[::1]` / `http://localhost` for local test servers only. */
  readonly allowLoopbackHttp?: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

function parseWebhookUrl(
  raw: string,
  allowLoopbackHttp: boolean,
): { readonly url: string; readonly host: string } | null {
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.protocol === "https:") {
    return { url: parsed.toString(), host: parsed.host };
  }
  if (
    allowLoopbackHttp &&
    parsed.protocol === "http:" &&
    LOOPBACK_HOSTS.has(parsed.hostname)
  ) {
    return { url: parsed.toString(), host: parsed.host };
  }
  return null;
}

function parseRetryAfterMs(
  header: string | null,
  nowMs: number,
): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isSafeInteger(seconds) && seconds >= 0) {
      return seconds * 1_000;
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.trunc(dateMs - nowMs);
  }
  return null;
}

function responseOutcome(
  response: Response,
  host: string,
  nowMs: number,
): SlackWebhookSendResult {
  if (response.status >= 200 && response.status < 300) {
    return { kind: "success", value: { status: response.status, host } };
  }
  if (response.status === 429) {
    return {
      kind: "refused",
      code: "quota-wait",
      retryAfterMs: parseRetryAfterMs(
        response.headers.get("retry-after"),
        nowMs,
      ),
    };
  }
  if (response.status >= 500) {
    return {
      kind: "remote-failure",
      cause: "server-fault",
      exhausted: true,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { kind: "refused", code: "access-missing" };
  }
  if (response.status >= 300 && response.status < 400) {
    return {
      kind: "remote-failure",
      cause: "unreachable",
      exhausted: true,
    };
  }
  return { kind: "refused", code: "invalid-reply" };
}

export function createSlackWebhookTransport(
  options: SlackWebhookTransportOptions = {},
): SlackWebhookTransport {
  const fetchFn = options.fetchImpl ?? fetch;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;

  return {
    async send({ destination, payload, deadline, nowMs }) {
      if (!assertReadOnlyPayload(payload)) {
        return { kind: "refused", code: "invalid-reply" };
      }
      const target = parseWebhookUrl(destination, allowLoopbackHttp);
      if (target === null) {
        return { kind: "refused", code: "access-missing" };
      }
      if (deadline.aborted()) return { kind: "refused", code: "cancelled" };
      const remaining = deadline.remainingMs();
      if (remaining <= 0) {
        return {
          kind: "remote-failure",
          cause: "unreachable",
          exhausted: true,
        };
      }

      const controller = new AbortController();
      const onAbort = () => controller.abort();
      deadline.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), remaining);

      try {
        const response = await fetchFn(target.url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(payload),
          redirect: "error",
          signal: controller.signal,
        });
        // Drain body so sockets are released cleanly without keeping response text.
        try {
          await response.arrayBuffer();
        } catch {
          // Ignore body drain errors after reading status/headers.
        }
        return responseOutcome(response, target.host, nowMs);
      } catch {
        if (deadline.aborted()) return { kind: "refused", code: "cancelled" };
        return {
          kind: "remote-failure",
          cause: "unreachable",
          exhausted: true,
        };
      } finally {
        clearTimeout(timer);
        deadline.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}
