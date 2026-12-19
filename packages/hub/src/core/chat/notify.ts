// Scope: OP-EXT-01 (`chat.slack.notify`) read-only notification service.
// Deduplicates delivery once per `(destination, occurrence)` in durable storage
// (`pending_delivery`) and routes every outbound Slack webhook call through
// `governedCall` (circuit breaker, outbound budget, and 5s deadline).
import { startDeadline } from "../clock.ts";
import { type GovernedDependencies, governedCall } from "../governed-call.ts";
import { failed, ok } from "../outcome.ts";
import { renderReadOnlySlackNotice } from "./notify-render.ts";
import type {
  NotificationReceipt,
  NotifyDeliveryStore,
  NotifyFailureCode,
  NotifyOutcome,
  ReadOnlyNotice,
  SlackWebhookTransport,
} from "./notify-types.ts";

/** Default per-delivery deadline per `OP-EXT-01` catalog (5 seconds). */
export const DEFAULT_NOTIFY_DEADLINE_MS = 5_000;

/** Default retry delay when a governed call fails without naming a wait floor. */
const DEFAULT_RETRY_DELAY_MS = 10_000;

export interface SlackNotifierOptions {
  readonly governed: GovernedDependencies;
  readonly store: NotifyDeliveryStore;
  readonly transport: SlackWebhookTransport;
  readonly deadlineMs?: number;
  readonly retryDelayMs?: number;
  readonly idGenerator?: () => string;
}

function mapCallFailure(code: string): NotifyFailureCode {
  if (
    code === "rate-limited" ||
    code === "quota-wait" ||
    code === "budget-exhausted"
  ) {
    return "rate-limited";
  }
  if (code === "deadline-passed") return "deadline-passed";
  if (code === "cancelled") return "cancelled";
  return "dependency-unavailable";
}

function canonicalArguments(notice: ReadOnlyNotice, text: string): string {
  return JSON.stringify({
    cause: notice.cause,
    destination: notice.destination,
    key: notice.key,
    occurrence: notice.occurrence,
    repoId: notice.repoId ?? null,
    target: notice.target,
    text,
  });
}

export function createSlackNotifier(options: SlackNotifierOptions) {
  const deadlineMs = options.deadlineMs ?? DEFAULT_NOTIFY_DEADLINE_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const nextId = options.idGenerator ?? (() => crypto.randomUUID());

  async function recordFailure(
    deliveryId: string,
    code: string,
    requests: 0 | 1,
    retryAfterMs: number | null,
  ): Promise<NotifyOutcome> {
    const finishedAtMs = options.governed.clock.wallMs();
    if (requests === 1) {
      await options.store.markSentAttempt({
        deliveryId,
        sentAtMs: finishedAtMs,
      });
    }
    const waitMs = retryAfterMs ?? retryDelayMs;
    if (code !== "cancelled") {
      await options.store.scheduleRetry({
        deliveryId,
        dueMs: finishedAtMs + Math.max(0, waitMs),
      });
    }
    return failed(mapCallFailure(code), {
      requests,
      retryAfterMs,
      deliveryId,
    });
  }

  return {
    async notify(
      notice: ReadOnlyNotice,
      callOptions?: { readonly signal?: AbortSignal },
    ): Promise<NotifyOutcome> {
      const rendered = renderReadOnlySlackNotice(notice);
      if (!rendered.ok) {
        return failed(rendered.failure.code, {
          requests: 0,
          retryAfterMs: null,
        });
      }

      const payload = rendered.value;
      const nowMs = options.governed.clock.wallMs();
      const begun = await options.store.begin({
        deliveryId: nextId(),
        occurrence: notice.occurrence,
        destination: notice.destination,
        argumentsJson: canonicalArguments(notice, payload.text),
        nowMs,
        inFlightUntilMs: nowMs + deadlineMs + 1_000,
      });
      if (!begun.ok) {
        return failed("store-unavailable", {
          requests: 0,
          retryAfterMs: null,
        });
      }
      if (begun.value.kind === "already-delivered") {
        return ok({
          status: "already-delivered",
          receipt: begun.value.receipt,
        });
      }
      if (begun.value.kind === "deferred") {
        return failed("rate-limited", {
          requests: 0,
          retryAfterMs: Math.max(0, begun.value.dueMs - nowMs),
          deliveryId: begun.value.deliveryId,
        });
      }

      const { deliveryId } = begun.value;
      const deadline = startDeadline(options.governed.clock, {
        allowancesMs: [deadlineMs],
        ...(callOptions?.signal === undefined
          ? {}
          : { signal: callOptions.signal }),
      });

      let transportRetryAfterMs: number | null = null;
      const outcome = await governedCall(options.governed, {
        key: notice.destination,
        cost: 1,
        deadline,
        requestId: `${deliveryId}:${nowMs}`,
        send: async ({ destination, deadline: sendDeadline }) => {
          const sent = await options.transport.send({
            destination,
            payload,
            deadline: sendDeadline,
            nowMs: options.governed.clock.wallMs(),
          });
          if (sent.retryAfterMs !== undefined) {
            transportRetryAfterMs = sent.retryAfterMs;
          }
          return sent;
        },
      });

      if (!outcome.ok) {
        return recordFailure(
          deliveryId,
          outcome.failure.code,
          outcome.failure.requests,
          outcome.failure.waitMs ?? transportRetryAfterMs,
        );
      }

      const receipt: NotificationReceipt = {
        deliveryId,
        occurrence: notice.occurrence,
        destination: notice.destination,
        deliveredAtMs: options.governed.clock.wallMs(),
        status: outcome.value.status,
        host: outcome.value.host,
      };
      const saved = await options.store.recordReceipt({ deliveryId, receipt });
      if (!saved.ok) {
        return failed("store-unavailable", {
          requests: 1,
          retryAfterMs: null,
          deliveryId,
        });
      }

      return ok({ status: "delivered", receipt });
    },
  };
}

export type SlackNotifier = ReturnType<typeof createSlackNotifier>;
