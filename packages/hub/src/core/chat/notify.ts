// Scope: OP-EXT-01 (`chat.slack.notify`) read-only notification service.
// Deduplicates delivery once per `(destination, occurrence)` in durable storage
// (`pending_delivery`) and routes every outbound Slack webhook call through
// `governedCall` (circuit breaker, outbound budget, and 5s deadline).
import { startDeadline } from "../clock.ts";
import {
  type GovernedDependencies,
  governedCall,
  type UnsettledBudget,
} from "../governed-call.ts";
import { failed, ok } from "../outcome.ts";
import { scrub } from "../redact.ts";
import { renderReadOnlySlackNotice } from "./notify-render.ts";
import type {
  NotificationReceipt,
  NotifyDeliveryStore,
  NotifyFailureCode,
  NotifyOutcome,
  ReadOnlyNotice,
  SlackWebhookSendResult,
  SlackWebhookTransport,
} from "./notify-types.ts";

/** Default per-delivery deadline per `OP-EXT-01` catalog (5 seconds). */
export const DEFAULT_NOTIFY_DEADLINE_MS = 5_000;

/** Default retry delay when a governed call fails without naming a wait floor. */
const MIN_RETRY_DELAY_MS = 1_000;
const DEFAULT_RETRY_DELAY_MS = 10_000;

export interface SlackNotifierOptions {
  readonly governed: GovernedDependencies;
  readonly store: NotifyDeliveryStore;
  readonly transport: SlackWebhookTransport;
  readonly deadlineMs?: number;
  readonly retryDelayMs?: number;
  readonly idGenerator?: () => string;
  readonly onDiagnostic?: (event: {
    readonly phase: "store" | "budget" | "call";
    readonly code: string;
  }) => void;
}

function reportDiagnostic(
  report: SlackNotifierOptions["onDiagnostic"],
  phase: "store" | "budget" | "call",
  code: string,
): void {
  try {
    report?.({ phase, code });
  } catch {
    // Diagnostics never alter delivery decisions.
  }
}

function mapCallFailure(code: string): NotifyFailureCode {
  if (
    code === "rate-limited" ||
    code === "quota-wait" ||
    code === "budget-exhausted"
  ) {
    return "rate-limited";
  }
  if (code === "budget-unavailable" || code === "reservation-unknown") {
    return "budget-unavailable";
  }
  if (code === "store-unavailable") return "store-unavailable";
  if (code === "deadline-passed") return "deadline-passed";
  if (code === "cancelled") return "cancelled";
  return "dependency-unavailable";
}

function isPostSendBudgetFailure(
  code: string,
  requests: 0 | 1,
  reconciliation: UnsettledBudget | undefined,
): boolean {
  return (
    requests === 1 &&
    reconciliation?.sent === true &&
    (code === "budget-unavailable" || code === "reservation-unknown")
  );
}

function canonicalArguments(notice: ReadOnlyNotice, text: string): string {
  return JSON.stringify({
    cause: notice.cause,
    destination: notice.destination,
    key: scrub(notice.key),
    occurrence: notice.occurrence,
    repoId: notice.repoId ?? null,
    target: scrub(notice.target),
    text,
  });
}

export function createSlackNotifier(options: SlackNotifierOptions) {
  const deadlineMs = options.deadlineMs ?? DEFAULT_NOTIFY_DEADLINE_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const nextId = options.idGenerator ?? (() => crypto.randomUUID());

  async function recordPostSendBudgetFailure(
    deliveryId: string,
    notice: ReadOnlyNotice,
    accepted: { readonly status: number; readonly host: string },
    code: string,
    reconciliation: UnsettledBudget,
  ): Promise<NotifyOutcome> {
    reportDiagnostic(options.onDiagnostic, "budget", code);
    const receipt: NotificationReceipt = {
      deliveryId,
      occurrence: notice.occurrence,
      destination: notice.destination,
      deliveredAtMs: options.governed.clock.wallMs(),
      status: accepted.status,
      host: accepted.host,
    };
    const saved = await options.store.recordReceipt({ deliveryId, receipt });
    if (!saved.ok) {
      reportDiagnostic(options.onDiagnostic, "store", saved.failure.code);
      return failed("store-unavailable", {
        requests: 1,
        retryAfterMs: null,
        deliveryId,
        reconciliation,
      });
    }
    return failed(mapCallFailure(code), {
      requests: 1,
      retryAfterMs: null,
      deliveryId,
      reconciliation,
    });
  }

  async function recordFailure(
    deliveryId: string,
    code: string,
    requests: 0 | 1,
    retryAfterMs: number | null,
    reconciliation?: UnsettledBudget,
    uncertain = false,
  ): Promise<NotifyOutcome> {
    const finishedAtMs = options.governed.clock.wallMs();
    const extra = reconciliation === undefined ? {} : { reconciliation };
    if (requests === 1) {
      const marked = await options.store.markSentAttempt({
        deliveryId,
        sentAtMs: finishedAtMs,
      });
      if (!marked.ok) {
        reportDiagnostic(options.onDiagnostic, "store", marked.failure.code);
        return failed("store-unavailable", {
          requests,
          retryAfterMs,
          deliveryId,
          ...extra,
        });
      }
    }
    // A post that may have landed is never re-sent: no due time, so no retry
    // starts until a person or reconciliation settles the delivery.
    const nextDueMs = uncertain
      ? null
      : code === "cancelled" && requests === 0
        ? finishedAtMs
        : finishedAtMs +
          Math.max(MIN_RETRY_DELAY_MS, retryAfterMs ?? retryDelayMs);
    const scheduled = await options.store.scheduleRetry({
      deliveryId,
      dueMs: nextDueMs,
    });
    if (!scheduled.ok) {
      reportDiagnostic(options.onDiagnostic, "store", scheduled.failure.code);
      return failed("store-unavailable", {
        requests,
        retryAfterMs,
        deliveryId,
        ...extra,
      });
    }
    if (reconciliation !== undefined) {
      reportDiagnostic(options.onDiagnostic, "budget", reconciliation.code);
    }
    return failed(mapCallFailure(code), {
      requests,
      retryAfterMs,
      deliveryId,
      ...extra,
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
      if (begun.value.kind === "uncertain") {
        reportDiagnostic(options.onDiagnostic, "store", "uncertain-delivery");
        return failed("dependency-unavailable", {
          requests: 0,
          retryAfterMs: null,
          deliveryId: begun.value.deliveryId,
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
      let transportResult: SlackWebhookSendResult | null = null;
      let acceptedDelivery: {
        readonly status: number;
        readonly host: string;
      } | null = null;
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
          transportResult = sent;
          if (sent.kind === "success") {
            acceptedDelivery = sent.value;
          }
          if (sent.retryAfterMs !== undefined) {
            transportRetryAfterMs = sent.retryAfterMs;
          }
          return sent;
        },
      });

      if (!outcome.ok) {
        const reconciliation = outcome.failure.reconciliation;
        if (
          acceptedDelivery !== null &&
          reconciliation !== undefined &&
          isPostSendBudgetFailure(
            outcome.failure.code,
            outcome.failure.requests,
            reconciliation,
          )
        ) {
          return recordPostSendBudgetFailure(
            deliveryId,
            notice,
            acceptedDelivery,
            outcome.failure.code,
            reconciliation,
          );
        }
        const last = transportResult as SlackWebhookSendResult | null;
        const uncertain =
          outcome.failure.requests === 1 &&
          (last === null ||
            (last.kind === "remote-failure" && last.cause === "unreachable"));
        return recordFailure(
          deliveryId,
          outcome.failure.code,
          outcome.failure.requests,
          outcome.failure.waitMs ?? transportRetryAfterMs,
          reconciliation,
          uncertain,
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
