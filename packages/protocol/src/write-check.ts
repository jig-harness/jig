// Additive browser routes for a write whose outcome the Hub could not confirm.
// `write.check` has the Hub look at the destination again and tells what was
// sent and what is there now. `write.settle` records a person's answer. The
// answer names the evidence it was given on, so one to an older view is refused.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";
import { SENT_TEXT } from "./sent-text.ts";

export const WRITE_CHECK_PATH = "/feed/write/check";
export const WRITE_SETTLE_PATH = "/feed/write/settle";
/** A page that shows the sent text asks for it, because an older one refuses an
 * answer with a field it does not know. */
export const WRITE_TEXT_HEADER = "x-jig-write-text";
export const WRITE_LINES = 8;
export const WRITE_LINE_LENGTH = 512;

const id = text(IDENTIFIER_PATTERN);
const inboxId = boundedString(1, 256);
const digest = text(DIGEST_PATTERN);
const moment = safeInt(0);
const url = boundedString(1, 2_048);
const lines = listOf(boundedString(1, WRITE_LINE_LENGTH), 0, WRITE_LINES);
const answer = oneOf(["arrived", "did-not-arrive"]);
const GRANT = {
  grantRevision: safeInt(1),
  grantExpiresAtMs: moment,
  serverTimeMs: moment,
};

const CHECK_REQUEST = closed({
  kind: literal("write.check"),
  v: literal(1),
  id,
  payload: closed({ inboxId }),
});
const CHECK_REPLY = closed({
  kind: literal("write.check"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed(
    {
      ...GRANT,
      /** `settled` once the Hub found the write, or a person answered. */
      state: oneOf(["waiting", "settled"]),
      /** What the Hub let the machine send, and when. */
      sent: lines,
      sentAtMs: nullable(moment),
      /** What the destination shows now, or null when the Hub cannot read it. */
      shown: nullable(closed({ lines, url: nullable(url) })),
      /** Names the write and what `shown` says. */
      evidence: nullable(digest),
      /** The answers that this evidence allows. */
      answers: listOf(answer, 0, 2),
      /** When "it did not arrive" may be answered, if that is later than now. */
      absentFromMs: nullable(moment),
      /** The machine was revoked, so nothing here knows whether it stopped. */
      machineRevoked: bool,
    },
    {
      /** An excerpt of the reply or the pull request that was sent, or null when
       * the Hub does not know it. Left out of any other write, and when nobody
       * asked for it. */
      text: nullable(SENT_TEXT),
    },
  ),
});
const SETTLE_REQUEST = closed({
  kind: literal("write.settle"),
  v: literal(1),
  id,
  payload: closed({ inboxId, evidence: digest, answer }),
});
const SETTLE_REPLY = closed({
  kind: literal("write.settle"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({ ...GRANT, answer }),
});

export type WriteCheckRequest = ReadShape<typeof CHECK_REQUEST>;
export type WriteCheckReply = ReadShape<typeof CHECK_REPLY>;
export type WriteCheck = WriteCheckReply["payload"];
export type WriteSettleRequest = ReadShape<typeof SETTLE_REQUEST>;
export type WriteSettleReply = ReadShape<typeof SETTLE_REPLY>;
export type WriteAnswer = WriteSettleRequest["payload"]["answer"];

const route = (
  name: string,
  path: string,
  request: (value: unknown) => boolean,
  reply: (value: unknown) => boolean,
) =>
  ({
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
    capabilities: ["work.operate"],
    request: { kind: name, check: request },
    replies: [{ kind: name, check: reply }],
    deliveries: [],
  }) satisfies RouteBinding;

export const WRITE_ROUTES = {
  "write.check": route(
    "write.check",
    WRITE_CHECK_PATH,
    (value) => CHECK_REQUEST(value, "write.check").ok,
    (value) => CHECK_REPLY(value, "write.check").ok,
  ),
  "write.settle": route(
    "write.settle",
    WRITE_SETTLE_PATH,
    (value) => SETTLE_REQUEST(value, "write.settle").ok,
    (value) => SETTLE_REPLY(value, "write.settle").ok,
  ),
} as const;
