// Scope: optional Web Push viewer operations (`push.config`, `push.subscribe`,
// `push.unsubscribe`) and the encrypted notification payload contract shared
// between the Hub and Relay's service worker. Outside the frozen Hub 1.0
// contract so older dispatchers, dashboards and Hubs without a VAPID key keep
// working unchanged.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const PUSH_CONFIG_PATH = "/feed/push/config";
export const PUSH_SUBSCRIBE_PATH = "/feed/push/subscribe";
export const PUSH_UNSUBSCRIBE_PATH = "/feed/push/unsubscribe";

export const MAX_PUSH_DEVICES_PER_VIEWER = 10;
/** Days without a visit after which a device behind a trusted front gets no
 * more notices, and the most an operator may set. */
export const DEFAULT_PUSH_TERM_DAYS = 7;
export const MAX_PUSH_TERM_DAYS = 30;
export const MAX_PUSH_READY_COUNT = 100_000;

export const PUSH_EVENT_KINDS = [
  "need-parked",
  "pr-ready",
  "followup-failed",
  "publication-waiting",
  "token-renewal",
  "reviewer-silent",
  "topic-questions",
] as const;
export type PushEventKind = (typeof PUSH_EVENT_KINDS)[number];

/** Sent by a page that knows the kind `topic-questions`. An older page reads a
 * reply with an unknown kind as broken, so it is never told of this one. */
export const QUESTION_NOTICES_HEADER = "x-jig-question-notices";
/** The Inbox at the questions, where a press on such a notice leads. */
export const QUESTIONS_PATH = "/#inbox?tab=decisions";
/** The Inbox at the tasks, where a press on a notice about one leads. */
export const TASKS_PATH = "/#inbox?tab=tasks";

export const PUSH_ALERT_STATES = ["alarm", "clear"] as const;
export type PushAlertState = (typeof PUSH_ALERT_STATES)[number];

const id = text(IDENTIFIER_PATTERN);
const endpoint = boundedString(1, 2048);
const base64urlKey = text(/^[A-Za-z0-9_-]{16,128}$/);
const eventKind = oneOf(PUSH_EVENT_KINDS);

function uniqueEventKinds(
  value: unknown,
  at: string,
):
  | { readonly ok: true; readonly value: readonly PushEventKind[] }
  | { readonly ok: false; readonly at: string } {
  const parsed = listOf(eventKind, 1, PUSH_EVENT_KINDS.length)(value, at);
  if (!parsed.ok) return parsed;
  if (new Set(parsed.value).size !== parsed.value.length)
    return { ok: false, at };
  return parsed;
}

const PUSH_CONFIG_REQUEST = closed({
  kind: literal("push.config"),
  v: literal(1),
  id,
  payload: closed({}, { endpoint }),
});
export type PushConfigRequest = ReadShape<typeof PUSH_CONFIG_REQUEST>;

const PUSH_SUBSCRIPTION_SUMMARY = closed({
  subscriptionId: id,
  eventKinds: uniqueEventKinds,
});

const PUSH_CONFIG_REPLY = closed({
  kind: literal("push.config"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed(
    {
      enabled: bool,
      vapidPublicKey: nullable(base64urlKey),
      maxDevices: safeInt(1, 100),
      activeCount: safeInt(0, 100),
      subscription: nullable(PUSH_SUBSCRIPTION_SUMMARY),
    },
    {
      /** Behind a trusted front: days without a visit after which the device's
       * notices stop. */
      termDays: safeInt(1, MAX_PUSH_TERM_DAYS),
      /** The Hub sends `topic-questions`. */
      questionNotices: literal(true),
    },
  ),
});
export type PushConfigReply = ReadShape<typeof PUSH_CONFIG_REPLY>;

const PUSH_SUBSCRIBE_REQUEST = closed({
  kind: literal("push.subscribe"),
  v: literal(1),
  id,
  payload: closed({
    endpoint,
    keys: closed({
      p256dh: base64urlKey,
      auth: base64urlKey,
    }),
    eventKinds: uniqueEventKinds,
  }),
});
export type PushSubscribeRequest = ReadShape<typeof PUSH_SUBSCRIBE_REQUEST>;

const PUSH_SUBSCRIBE_REPLY = closed({
  kind: literal("push.subscribe"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    subscriptionId: id,
    eventKinds: uniqueEventKinds,
    activeCount: safeInt(1, 100),
    maxDevices: safeInt(1, 100),
  }),
});
export type PushSubscribeReply = ReadShape<typeof PUSH_SUBSCRIBE_REPLY>;

const PUSH_UNSUBSCRIBE_REQUEST = closed({
  kind: literal("push.unsubscribe"),
  v: literal(1),
  id,
  payload: closed({}, { endpoint, subscriptionId: id }),
});
export type PushUnsubscribeRequest = ReadShape<typeof PUSH_UNSUBSCRIBE_REQUEST>;

const PUSH_UNSUBSCRIBE_REPLY = closed({
  kind: literal("push.unsubscribe"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    removed: bool,
    activeCount: safeInt(0, 100),
  }),
});
export type PushUnsubscribeReply = ReadShape<typeof PUSH_UNSUBSCRIBE_REPLY>;

/** How many questions a notice is about, and whether it is the reminder, or
 * tells of answers that an agent reported as this person's. */
const QUESTIONS_TOLD = closed(
  { count: safeInt(1, MAX_PUSH_READY_COUNT), late: bool },
  { reported: literal(true) },
);
export type QuestionsTold = ReadShape<typeof QUESTIONS_TOLD>;

/** The words of a notice about questions from topics. It stands on a locked
 * screen, so it says a number and nothing of what is asked. */
export function questionNotice({ count, late, reported }: QuestionsTold): {
  readonly title: string;
  readonly body: string;
} {
  const one = count === 1;
  const read = `Open Jig to read ${one ? "it" : "them"}.`;
  if (reported)
    return {
      title: one
        ? "An agent reported your answer"
        : `An agent reported ${count} of your answers`,
      body: `Open Jig to check ${one ? "it" : "them"}.`,
    };
  const waits = `${count} ${one ? "question waits" : "questions wait"}`;
  return late
    ? {
        title: `${waits} past ${one ? "its" : "their"} time`,
        body: `Nothing was chosen for you. ${read}`,
      }
    : { title: waits, body: read };
}

/** The words of a notice about tasks. It has the kind and the number of one
 * about questions, and leads to the tasks. An installed copy of Jig that is
 * older than tasks calls them questions, and opens where Jig begins. */
export function taskNotice({
  count,
  late,
}: Pick<QuestionsTold, "count" | "late">): {
  readonly title: string;
  readonly body: string;
} {
  const one = count === 1;
  const waits = one ? "1 task waits for you" : `${count} tasks wait for you`;
  const read = `Open Jig to read ${one ? "it" : "them"}.`;
  return late
    ? { title: `${waits} past ${one ? "its" : "their"} time`, body: read }
    : { title: waits, body: read };
}

/** Payload decrypted inside Relay's service worker `push` handler. */
const PUSH_NOTIFICATION_PAYLOAD = closed(
  {
    v: literal(1),
    kind: eventKind,
    title: boundedString(1, 120),
    body: boundedString(1, 240),
    tag: text(/^[A-Za-z0-9._:-]{1,128}$/),
    path: boundedString(1, 256),
  },
  {
    readyCount: safeInt(0, MAX_PUSH_READY_COUNT),
    alert: oneOf(PUSH_ALERT_STATES),
    /** With `topic-questions` alone. A worker that does not know the field
     * does not know the kind either. */
    questions: QUESTIONS_TOLD,
  },
);
export type PushNotificationPayload = ReadShape<
  typeof PUSH_NOTIFICATION_PAYLOAD
>;

export const isPushConfigRequest = (
  value: unknown,
): value is PushConfigRequest => PUSH_CONFIG_REQUEST(value, "push.config").ok;

export const isPushConfigReply = (value: unknown): value is PushConfigReply =>
  PUSH_CONFIG_REPLY(value, "push.config").ok;

export const isPushSubscribeRequest = (
  value: unknown,
): value is PushSubscribeRequest =>
  PUSH_SUBSCRIBE_REQUEST(value, "push.subscribe").ok;

export const isPushSubscribeReply = (
  value: unknown,
): value is PushSubscribeReply =>
  PUSH_SUBSCRIBE_REPLY(value, "push.subscribe").ok;

export const isPushUnsubscribeRequest = (
  value: unknown,
): value is PushUnsubscribeRequest => {
  const parsed = PUSH_UNSUBSCRIBE_REQUEST(value, "push.unsubscribe");
  if (!parsed.ok) return false;
  const { endpoint: ep, subscriptionId } = parsed.value.payload;
  return ep !== undefined || subscriptionId !== undefined;
};

export const isPushUnsubscribeReply = (
  value: unknown,
): value is PushUnsubscribeReply =>
  PUSH_UNSUBSCRIBE_REPLY(value, "push.unsubscribe").ok;

/** Validates that a notification click target is strictly a same-origin relative
 * path starting with `/` (rejecting `//`, `/\`, backslashes, control chars, and
 * external schemes/origins). */
export function isSafePushTargetPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 256)
    return false;
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\"))
    return false;
  if (path.includes("\\")) return false;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export function parsePushNotificationPayload(
  value: unknown,
): PushNotificationPayload | undefined {
  const parsed = PUSH_NOTIFICATION_PAYLOAD(value, "push.notification");
  if (!parsed.ok) return undefined;
  if (!isSafePushTargetPath(parsed.value.path)) return undefined;
  return parsed.value;
}

function browserRoute(
  name: string,
  path: string,
  checkRequest: (value: unknown) => boolean,
  checkReply: (value: unknown) => boolean,
): RouteBinding {
  return {
    name,
    opIds: [],
    endpoints: (["feed", "auth"] as const).map((listener) => ({
      method: "POST",
      path,
      listener,
      direction: "client-to-hub",
    })),
    version: 1,
    idempotencyClass: "state-idempotent",
    capabilities: ["work.read"],
    request: { kind: name, check: checkRequest },
    replies: [{ kind: name, check: checkReply }],
    deliveries: [],
  };
}

export const PUSH_CONFIG_ROUTE = browserRoute(
  "push.config",
  PUSH_CONFIG_PATH,
  isPushConfigRequest,
  isPushConfigReply,
);

export const PUSH_SUBSCRIBE_ROUTE = browserRoute(
  "push.subscribe",
  PUSH_SUBSCRIBE_PATH,
  isPushSubscribeRequest,
  isPushSubscribeReply,
);

export const PUSH_UNSUBSCRIBE_ROUTE = browserRoute(
  "push.unsubscribe",
  PUSH_UNSUBSCRIBE_PATH,
  isPushUnsubscribeRequest,
  isPushUnsubscribeReply,
);

export const PUSH_ROUTES = {
  "push.config": PUSH_CONFIG_ROUTE,
  "push.subscribe": PUSH_SUBSCRIBE_ROUTE,
  "push.unsubscribe": PUSH_UNSUBSCRIBE_ROUTE,
} as const;
