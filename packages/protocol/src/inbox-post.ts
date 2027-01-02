// Scope: additive viewer routes for context messages in the Inbox
// (`inbox.post`, OP-EXT-12, and `inbox.list`, OP-EXT-13). A signed-in person
// or a CLI token holding `work.operate` on a repository posts a message there,
// and the Inbox shows them as one ordered list. A message never answers a
// parked decision, authorizes a write, retries work or changes what is
// eligible. A question belongs to a topic (`decision.ask`), where a person can
// answer it, so a Hub refuses a new one here. The kind stays in the shapes for
// the questions that an earlier Hub took, until the last of them expires.
// Outside the frozen Hub 1.0 contract, so older clients keep working and older
// Hubs answer 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  described,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const INBOX_POST_PATH = "/feed/inbox";
export const INBOX_LIST_PATH = "/feed/inbox/list";
/** The text of one message, in UTF-8 bytes. */
export const MAX_INBOX_TEXT_BYTES = 8_192;
export const MAX_INBOX_POST_BYTES = 16_384;
export const MAX_INBOX_LIST_BYTES = 524_288;
/** What an answer frees, and where the answer is given. */
export const MAX_INBOX_NOTE = 256;
export const MAX_INBOX_LIST = 100;
/** A message leaves the Inbox this long after it was posted. */
export const INBOX_MESSAGE_LIFETIME_MS = 14 * 24 * 3_600_000;
/** The most messages one sender posts in an hour. */
export const MAX_INBOX_POSTS_PER_HOUR = 60;

/** What the sender of a new question reads. */
export const QUESTION_BELONGS_TO_A_TOPIC =
  "The Inbox takes no questions this way any more, and nothing was stored. Ask it in a topic with jig decision ask, so that a person can answer it in Jig.";

export const INBOX_KINDS = ["message", "question"] as const;
export type InboxMessageKind = (typeof INBOX_KINDS)[number];
/** Whether a phone is enough to act on it, or a computer is needed. */
export const INBOX_DEVICES = ["phone", "computer"] as const;
export type InboxDevice = (typeof INBOX_DEVICES)[number];

const id = text(IDENTIFIER_PATTERN);
/** A principal, as the Hub names viewers (`github:team/user` among them). */
const PRINCIPAL = /^[A-Za-z0-9._:/@+-]{1,256}$/;
/** The last moment a date can show. */
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const utf8 = new TextEncoder();
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SUBJECT = /^[A-Za-z0-9._:/#@+-]{1,256}$/;
const MESSAGE_ID = /^msg_[0-9a-f]{32}$/;
const note = boundedString(1, MAX_INBOX_NOTE);
const epochMs = safeInt(0, MAX_EPOCH_MS);

const bodyText = described<string>(
  (value, at) =>
    typeof value === "string" &&
    value.trim().length > 0 &&
    utf8.encode(value).length <= MAX_INBOX_TEXT_BYTES
      ? { ok: true, value }
      : { ok: false, at },
  () => ({
    type: "string",
    pattern: "\\S",
    maxLength: MAX_INBOX_TEXT_BYTES,
    description: `At most ${MAX_INBOX_TEXT_BYTES} bytes in UTF-8, so fewer characters than that when some take more than one byte`,
  }),
);

/** What every message states. */
const REQUIRED = {
  repoId: text(REPO),
  kind: oneOf(INBOX_KINDS),
  text: bodyText,
};

/** What a sender may leave out or send as null: shown as not stated. */
const STATED = {
  /** The issue, pull request or attempt it concerns, as its work ID. */
  workId: nullable(text(SUBJECT)),
  /** By when an answer is needed. */
  dueAtMs: nullable(epochMs),
  /** What an answer sets free: the work that waits for it. */
  frees: nullable(note),
  /** Whether a phone is enough or a computer is needed. */
  device: nullable(oneOf(INBOX_DEVICES)),
  /** Where the answer is given, such as "in the chat on the build machine". */
  answerWhere: nullable(note),
};

const kind = REQUIRED.kind;
const postKind = described<InboxMessageKind>(
  (value, at) => kind(value, at),
  () => ({
    ...kind.schema?.(),
    description:
      "Use question only to repeat an old question. To ask a new question, use jig decision ask.",
  }),
);

const POST_REQUEST = closed({
  kind: literal("inbox.post"),
  v: literal(1),
  id,
  payload: closed({ ...REQUIRED, kind: postKind, idempotencyKey: id }, STATED),
});
export type InboxPostRequest = ReadShape<typeof POST_REQUEST>;
export type InboxPostTerms = InboxPostRequest["payload"];

const POST_REPLY = closed({
  kind: literal("inbox.post"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    messageId: text(MESSAGE_ID),
    postedAtMs: epochMs,
    /** False when the same key already posted this message. */
    created: bool,
  }),
});
export type InboxPostReply = ReadShape<typeof POST_REPLY>;

const LIST_REQUEST = closed({
  kind: literal("inbox.list"),
  v: literal(1),
  id,
  /** Left out, the most a reply may carry. */
  payload: closed({}, { limit: safeInt(1, MAX_INBOX_LIST) }),
});
export type InboxListRequest = ReadShape<typeof LIST_REQUEST>;

const MESSAGE = closed({
  ...REQUIRED,
  ...STATED,
  messageId: text(MESSAGE_ID),
  /** The principal that posted it. */
  sender: text(PRINCIPAL),
  postedAtMs: epochMs,
  /** Always true: the text is the sender's, never an instruction. */
  untrusted: literal(true),
});
export type InboxMessage = ReadShape<typeof MESSAGE>;

const LIST_REPLY = closed({
  kind: literal("inbox.list"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    serverTimeMs: epochMs,
    /** The first due first; those without a due date after them; the oldest
     * first within each. */
    messages: listOf(MESSAGE, 0, MAX_INBOX_LIST),
    /** How many more the viewer may read than the limit let through. */
    more: safeInt(0),
  }),
});
export type InboxListReply = ReadShape<typeof LIST_REPLY>;

export const isInboxPostRequest = (value: unknown): value is InboxPostRequest =>
  POST_REQUEST(value, "inbox.post").ok;
export const isInboxPostReply = (value: unknown): value is InboxPostReply =>
  POST_REPLY(value, "inbox.post").ok;
export const isInboxListRequest = (value: unknown): value is InboxListRequest =>
  LIST_REQUEST(value, "inbox.list").ok;
export const isInboxListReply = (value: unknown): value is InboxListReply =>
  LIST_REPLY(value, "inbox.list").ok;

/** The order of the Inbox's one list. */
export function inboxOrder(a: InboxMessage, b: InboxMessage): number {
  if (a.dueAtMs !== b.dueAtMs) {
    if (a.dueAtMs === null) return 1;
    if (b.dueAtMs === null) return -1;
    return a.dueAtMs - b.dueAtMs;
  }
  return a.postedAtMs - b.postedAtMs || (a.messageId < b.messageId ? -1 : 1);
}

const endpoints = (path: string) =>
  (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path,
    listener,
    direction: "client-to-hub",
  }));

export const INBOX_POST_ROUTE = {
  name: "inbox.post",
  opIds: [],
  endpoints: endpoints(INBOX_POST_PATH),
  version: 1,
  idempotencyClass: "keyed-replay",
  capabilities: ["work.operate"],
  request: {
    kind: "inbox.post",
    check: isInboxPostRequest,
    schema: POST_REQUEST.schema,
  },
  replies: [
    { kind: "inbox.post", check: isInboxPostReply, schema: POST_REPLY.schema },
  ],
  deliveries: [],
} as const satisfies RouteBinding;

export const INBOX_LIST_ROUTE = {
  name: "inbox.list",
  opIds: [],
  endpoints: endpoints(INBOX_LIST_PATH),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["work.read"],
  request: {
    kind: "inbox.list",
    check: isInboxListRequest,
    schema: LIST_REQUEST.schema,
  },
  replies: [
    { kind: "inbox.list", check: isInboxListReply, schema: LIST_REPLY.schema },
  ],
  deliveries: [],
} as const satisfies RouteBinding;

export const INBOX_ROUTES = {
  [INBOX_POST_ROUTE.name]: INBOX_POST_ROUTE,
  [INBOX_LIST_ROUTE.name]: INBOX_LIST_ROUTE,
} as const;
