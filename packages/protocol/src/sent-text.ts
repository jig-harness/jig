// Scope: the text of a review reply or a pull request whose outcome its host
// cannot prove. The host hands over a bounded excerpt right before it escalates
// the write, so that a person can compare it with what the destination shows.
// The frozen contract does not have this message: a Hub that does not know it
// refuses it, and the host escalates all the same.
import {
  bool,
  boundedString,
  closed,
  IDENTIFIER_PATTERN,
  literal,
  nullable,
  type ReadShape,
  type ShapeReader,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const SENT_TEXT_PATH = "/v1/effect/sent-text";
export const SENT_TITLE_LENGTH = 256;
export const SENT_TEXT_LENGTH = 2_000;

const id = text(IDENTIFIER_PATTERN);
const reservationId = text(/^[0-9a-f]{32}$/);

const wellFormed = (min: number, max: number): ShapeReader<string> => {
  const bounded = boundedString(min, max);
  return (value, at) => {
    const read = bounded(value, at);
    return read.ok && read.value.isWellFormed() ? read : { ok: false, at };
  };
};

export const SENT_TEXT = closed({
  /** The title of a pull request. A reply has none. */
  title: nullable(wellFormed(1, SENT_TITLE_LENGTH)),
  text: wellFormed(0, SENT_TEXT_LENGTH),
  /** Whether the title or the text went on. */
  cut: bool,
});
export type SentText = ReadShape<typeof SENT_TEXT>;

const REQUEST = closed({
  kind: literal("effect.sent-text"),
  v: literal(1),
  id,
  payload: closed({
    reservationId,
    invocationId: reservationId,
    sent: SENT_TEXT,
  }),
});
const REPLY = closed({
  kind: literal("effect.sent-text"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({ reservationId, recordedAtMs: safeInt(1) }),
});
export type SentTextRequest = ReadShape<typeof REQUEST>;
export type SentTextReply = ReadShape<typeof REPLY>;

export const isSentTextRequest = (value: unknown): value is SentTextRequest =>
  REQUEST(value, "effect.sent-text").ok;

export const isSentTextReply = (value: unknown): value is SentTextReply =>
  REPLY(value, "effect.sent-text").ok;

/** The first `length` characters, without half of a character at the end. */
const start = (value: string, length: number) =>
  value.length <= length
    ? value
    : value.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");

/** What of a title and a text a host hands over. */
export function excerptOf(title: string | null, body: string): SentText {
  const excerpt = {
    title: title && start(title, SENT_TITLE_LENGTH),
    text: start(body, SENT_TEXT_LENGTH),
  };
  return {
    title: excerpt.title || null,
    text: excerpt.text,
    cut: excerpt.text !== body || (excerpt.title ?? "") !== (title ?? ""),
  };
}
