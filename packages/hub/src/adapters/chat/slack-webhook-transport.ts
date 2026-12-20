// Scope: outbound HTTPS Slack Incoming Webhook transport adapter for OP-EXT-01.
// Posts only to Slack's webhook hosts over TLS (with an explicit loopback-only opt-in for local fake-Slack
// tests), forbids HTTP redirects, bounds every request by the governed deadline,
// maps HTTP 429 `Retry-After` to `quota-wait` (deferring the occurrence in
// `pending_delivery` without tripping the circuit breaker), and never returns
// the secret webhook URL in any result, diagnostic, or error.
import { LOOPBACK_HOSTS, SLACK_HOOK_HOSTS } from "./slack-hosts.ts";
import { assertReadOnlyPayload } from "../../core/chat/notify-render.ts";
import type {
  SlackWebhookSendResult,
  SlackWebhookTransport,
} from "../../core/chat/notify-types.ts";

export interface SlackWebhookTransportOptions {
  readonly fetchImpl?: typeof fetch;
  /** Allow `http://127.0.0.1` / `http://[::1]` / `http://localhost` for local test servers only. */
  readonly allowLoopbackHttp?: boolean;
  /** Redacted error diagnostics; never carries the secret webhook URL. */
  readonly onDiagnostic?: (event: {
    readonly phase: "fetch" | "drain";
    readonly code: string;
  }) => void;
}

/** Upper bound on honoured `Retry-After` delays (1 hour) to avoid overflow or unbounded deferral. */
const MAX_RETRY_AFTER_MS = 3_600_000;

function reportDiagnostic(
  report: SlackWebhookTransportOptions["onDiagnostic"],
  phase: "fetch" | "drain",
  code: string,
): void {
  try {
    report?.({ phase, code });
  } catch {
    // Diagnostics never alter transport results.
  }
}

function redactedErrorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) {
      return code;
    }
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(error.name)) {
      return error.name;
    }
  }
  return "transport-error";
}

function parseWebhookUrl(
  raw: string,
  allowLoopbackHttp: boolean,
): { readonly url: string; readonly host: string } | null {
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.protocol === "https:" && SLACK_HOOK_HOSTS.has(parsed.hostname)) {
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
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.trunc(seconds * 1_000));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.trunc(dateMs - nowMs));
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

      const body = JSON.stringify(payload);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      deadline.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), remaining);

      let response: Response;
      try {
        response = await fetchFn(target.url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body,
          redirect: "error",
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        deadline.signal?.removeEventListener("abort", onAbort);
        if (deadline.aborted()) return { kind: "refused", code: "cancelled" };
        reportDiagnostic(
          options.onDiagnostic,
          "fetch",
          redactedErrorCode(error),
        );
        return {
          kind: "remote-failure",
          cause: "unreachable",
          exhausted: true,
        };
      }
      try {
        await response.arrayBuffer();
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "drain",
          redactedErrorCode(error),
        );
      } finally {
        clearTimeout(timer);
        deadline.signal?.removeEventListener("abort", onAbort);
      }
      return responseOutcome(response, target.host, nowMs);
    },
  };
}
