// Scope: read-only notification contracts for OP-EXT-01 (`chat.slack.notify`).
// A notification carries read-only facts and copy-only command text; it never
// carries interactive actions, buttons, or authority tokens, and stays strictly
// separate from the OP-EXT-02 Slack action bridge.
import type { Deadline } from "../clock.ts";
import type { SendResult, UnsettledBudget } from "../governed-call.ts";
import type { Outcome } from "../outcome.ts";
import type { Awaitable } from "../viewer/ports.ts";

/** Supported notification causes in the hosted Hub (`OP-EXT-01`). */
export const NOTICE_CAUSES = [
  "ready",
  "parked",
  "needs-person",
  "escalated",
  "host-fault",
] as const;

export type NoticeCause = (typeof NOTICE_CAUSES)[number];

/**
 * Legacy notification mechanisms from the frozen main release (`v0.442.5`) that
 * the hosted Hub explicitly retires rather than porting.
 */
export interface RetiredNoticeMechanism {
  readonly id: string;
  readonly legacySource: string;
  readonly replacement: string;
  readonly reason: string;
}

export const RETIRED_NOTICE_MECHANISMS: readonly RetiredNoticeMechanism[] = [
  {
    id: "orca-card",
    legacySource: "plugin/dispatch/lib/runtime/orca-notify.ts",
    replacement: "Relay Inbox and OP-EXT-01 chat.slack.notify",
    reason:
      "Managed mode has no host-local Orca notices workspace comment or card overflow tracking.",
  },
  {
    id: "notices-read",
    legacySource: "plugin/dispatch/lib/notices-read.ts",
    replacement: "Relay Inbox read state",
    reason:
      "Incoming Slack webhooks provide no read-receipt readback; read state belonged only to the retired Orca card.",
  },
  {
    id: "timer-renotify-sweep",
    legacySource:
      "plugin/dispatch/lib/actions/notify.ts and plugin/dispatch/lib/notice-records.ts",
    replacement: "Event-driven OP-EXT-01 pending_delivery once per occurrence",
    reason:
      "Retired with the timer-based discovery tick (OP-HOST-18); durable pending_delivery sends once per (destination, occurrence).",
  },
  {
    id: "local-unreported-launch",
    legacySource:
      "plugin/dispatch/lib/notices.ts (unreportedNotice, followupUnreportedNotice)",
    replacement: "Hub attempt lease expiry and OP-EFF-09 effect.escalate",
    reason:
      "Managed workers report through OP-HOST-07 work.result under Hub-owned attempt leases rather than local launch files.",
  },
  {
    id: "local-rearm-lock",
    legacySource:
      "plugin/dispatch/lib/notices.ts (rearmLockNotice, rearmFailureNotice)",
    replacement: "Hub-scheduled OP-HOST-04 work.claim review rounds",
    reason:
      "Managed drive rounds are scheduled centrally by the Hub without host-local drive re-arm locks.",
  },
  {
    id: "local-busy-checkout-holder",
    legacySource: "plugin/dispatch/lib/holder-notices.ts",
    replacement: "Isolated managed worker workspaces",
    reason:
      "Managed workers run in isolated workspaces rather than competing for a person's unmanaged checkout.",
  },
  {
    id: "tick-lane-weights-skip",
    legacySource:
      "plugin/dispatch/lib/failure-notices.ts (skippedWeightsCause)",
    replacement: "Event-driven Hub eligibility and offers",
    reason:
      "Timer-tick lane weights were retired with the discovery tick (OP-HOST-18).",
  },
  {
    id: "non-slack-webhooks",
    legacySource: "plugin/chat/webhook.ts (text/ntfy and discord formats)",
    replacement: "Post-cutover OP-EXT-03 outbound.webhook.deliver",
    reason:
      "Cutover scope retains Slack notifications (OP-EXT-01) and defers generic outbound webhooks past cutover.",
  },
] as const;

/** One option of a framed decision, rendered strictly as read-only text. */
export interface NoticeOption {
  readonly name: string;
  readonly changes: string | null;
  readonly costs: string | null;
  readonly recommended: boolean;
}

/** A framed decision summarized in a read-only notification. */
export interface NoticeDecision {
  readonly key: string;
  readonly digest?: string;
  readonly question: string | null;
  readonly recommendation: string | null;
  readonly options: readonly NoticeOption[];
}

/** Read-only links attached to a notification (never interactive callbacks). */
export interface NoticeLinks {
  readonly pullRequest?: string;
  readonly issue?: string;
  readonly dashboard?: string;
}

/**
 * Input to `OP-EXT-01` (`chat.slack.notify`). Interactive fields are forbidden
 * at both the type level and runtime so a notification can never carry an action.
 */
export interface ReadOnlyNotice {
  /** Stable occurrence identity; combined with `destination`, sends once per occurrence. */
  readonly occurrence: string;
  /** Logical breaker/destination key (never a raw webhook URL or secret). */
  readonly destination: string;
  readonly repoId?: string;
  readonly target: string;
  readonly cause: NoticeCause;
  /** First line of the rendered notice, matching dashboard/issue identity. */
  readonly key: string;
  readonly summary: string;
  readonly address?: string;
  readonly links?: NoticeLinks;
  /** Copy-only CLI commands, rendered as plain text without interactive triggers. */
  readonly acts?: readonly string[];
  readonly decisions?: readonly NoticeDecision[];
  readonly actions?: never;
  readonly blocks?: never;
  readonly buttons?: never;
  readonly attachments?: never;
  readonly actionId?: never;
  readonly callbackId?: never;
}

/**
 * Outgoing Slack webhook JSON body. Strictly plain text with link/media
 * previews disabled and zero interactive elements.
 */
export interface ReadOnlySlackWebhookPayload {
  readonly text: string;
  readonly unfurl_links: false;
  readonly unfurl_media: false;
}

/** Receipt persisted on confirmed 2xx delivery. Never carries the webhook URL. */
export interface NotificationReceipt {
  readonly deliveryId: string;
  readonly occurrence: string;
  readonly destination: string;
  readonly deliveredAtMs: number;
  readonly status: number;
  readonly host: string;
}

/** Durable row mirroring the Hub's `pending_delivery` table. */
export interface PendingDeliveryRecord {
  readonly deliveryId: string;
  readonly occurrence: string;
  readonly destination: string;
  readonly firstSendMs: number | null;
  readonly dueMs: number | null;
  readonly argumentsJson: string;
  readonly receipt: NotificationReceipt | null;
}

export type BeginDeliveryResult =
  | {
      readonly kind: "already-delivered";
      readonly receipt: NotificationReceipt;
    }
  | {
      readonly kind: "deferred";
      readonly deliveryId: string;
      readonly dueMs: number;
    }
  | {
      readonly kind: "send";
      readonly deliveryId: string;
      readonly firstSendMs: number | null;
    }
  /** A POST may have reached Slack without a receipt: never sent again automatically. */
  | { readonly kind: "uncertain"; readonly deliveryId: string };

/** Storage port backed by `pending_delivery` (`UNIQUE(p, destination, occurrence)`). */
export interface NotifyDeliveryStore {
  begin(input: {
    readonly deliveryId: string;
    readonly occurrence: string;
    readonly destination: string;
    readonly argumentsJson: string;
    readonly nowMs: number;
    /** In-flight lease time until which concurrent callers defer without sending a duplicate. */
    readonly inFlightUntilMs: number;
  }): Awaitable<Outcome<BeginDeliveryResult, "store-unavailable">>;
  markSentAttempt(input: {
    readonly deliveryId: string;
    readonly sentAtMs: number;
    /** Lease time until which concurrent callers defer while the POST is in flight. */
    readonly inFlightUntilMs?: number;
  }): Awaitable<Outcome<void, "store-unavailable">>;
  recordReceipt(input: {
    readonly deliveryId: string;
    readonly receipt: NotificationReceipt;
  }): Awaitable<Outcome<void, "store-unavailable">>;
  scheduleRetry(input: {
    readonly deliveryId: string;
    readonly dueMs: number | null;
  }): Awaitable<Outcome<void, "store-unavailable">>;
  getByOccurrence(
    destination: string,
    occurrence: string,
  ): Awaitable<Outcome<PendingDeliveryRecord | undefined, "store-unavailable">>;
  listDue(
    nowMs: number,
    limit: number,
  ): Awaitable<Outcome<readonly PendingDeliveryRecord[], "store-unavailable">>;
}

export type SlackWebhookSendResult = SendResult<{
  readonly status: number;
  readonly host: string;
}> & {
  /** Parsed `Retry-After` delay in milliseconds on HTTP 429, when supplied by Slack. */
  readonly retryAfterMs?: number | null;
};

/** Outbound transport port invoked only inside `governedCall`. */
export interface SlackWebhookTransport {
  send(input: {
    readonly destination: string;
    readonly payload: ReadOnlySlackWebhookPayload;
    readonly deadline: Deadline;
    readonly nowMs: number;
  }): Promise<SlackWebhookSendResult>;
}

export type NotifyFailureCode =
  | "invalid-notice"
  | "action-forbidden"
  | "rate-limited"
  | "dependency-unavailable"
  | "budget-unavailable"
  | "deadline-passed"
  | "cancelled"
  | "store-unavailable";

export interface NotifyFailureEvidence {
  readonly requests: 0 | 1;
  readonly retryAfterMs: number | null;
  readonly deliveryId?: string;
  /** Present when the governed budget reservation/settlement could not complete and needs reconciliation. */
  readonly reconciliation?: UnsettledBudget;
}

export type NotifySuccess =
  | {
      readonly status: "delivered";
      readonly receipt: NotificationReceipt;
    }
  | {
      readonly status: "already-delivered";
      readonly receipt: NotificationReceipt;
    };

export type NotifyOutcome = Outcome<
  NotifySuccess,
  NotifyFailureCode,
  NotifyFailureEvidence
>;
