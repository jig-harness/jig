/**
 * A person's answer to a parked question as one pull-request comment, the
 * `drive-answer` record, written by `jig send … answer` and by the dispatch
 * dashboard's Send alike:
 *
 *   answer <key>: <text>
 *   note <key>: <note>
 *
 *   <!-- jig-send-answer
 *   {"kind":"drive-answer","v":1,"key":"answer:<key>","writer":{…},"at":"…","pr":<PR>,"decision":"<digest>","choice":{"option":"<name>","form":"approve|choose"}}
 *   -->
 *
 * The first line is what the re-arm reads (`driver/rearm.ts`): an
 * `answer <key>:` line, from an author the forge vouches for, after the
 * park. A structured answer's text is `approve` or `choose <option>`, ending
 * with the digest of the framing the person read (`approve [<digest>]`)
 * when the park has one, and may have a `note <key>:` line beside it; its
 * record then carries the digest (`decision`) and the option chosen and its
 * form (`choice`) as payload fields. The record stays at version 1: a reader
 * that does not know a payload field ignores it. The hidden marker holds the
 * record envelope, which names the writer: `jig send` names its login and
 * its host (as a digest, like every record on the forge), the dashboard's
 * Send its login and `BROWSER_HOST`. A comment carrying any other hidden
 * marker is a script's and never a person's answer; this record is the one
 * marker an answer may carry, so the readers take it out
 * (`withoutAnswerRecord`) before they apply that rule and before they hand
 * the comment to a pass. It adds no authority: who may answer is still the
 * re-arm's rule for an author. What it does tell is a sent answer from the
 * other comments of a login: the dispatcher's readers leave out their own
 * identity's comments except one whose record reads (`readSentAnswer`) and
 * agrees with its answer line, which is how a person who shares that identity
 * answers. On a tracker other than the forge the same record sits on the
 * item's comment, with no pull request in it.
 *
 * An answer the dashboard's act route sent (`jig send` run with
 * `JIG_SEND_VIA=hub`) carries the payload field `via: "hub"`. It says how
 * the answer reached `jig send`, and it is never proof that a person gave
 * it: no reader in Jig takes such an answer as an attested class's answer
 * (GLOSSARY.md, "Attested class").
 *
 * One comment answers one key, so a card of several decisions is sent as
 * one comment per decision (`cardAnswerComments`).
 *
 * No `node:` import: the dashboard's page bundles it.
 */
import { type Envelope, decodeMarker, encode } from "../records/envelope.ts";
import type { Writer } from "../records/writer-shape.ts";
import { matches } from "../shapes.ts";
import { ANSWER_PAYLOAD_SHAPE } from "../records/marker-shapes.ts";
import { isRecord } from "../guards.ts";
import {
  answerLine,
  type CardAnswer,
  cardAnswerText,
  noteLine,
  type WrittenChoice,
} from "../decision-card.ts";

/** The record's kind in the records registry. */
export const ANSWER_KIND = "drive-answer";
/** The hidden marker the record sits in. */
const ANSWER_MARKER = "jig-send-answer";
const ANSWER_OPEN = `<!-- ${ANSWER_MARKER}`;
const ANSWER_CLOSE = "\n-->";
/** The host a record on the forge or the tracker names: a digest, never a machine's name. */
const HOST_DIGEST = /^sha256:[0-9a-f]{16}$/;

/** What a structured answer adds to its comment: the note line and the record's payload fields. */
export interface StructuredParts {
  note?: string;
  /** The digest of the framing the person read; absent on a park from before digests. */
  decision?: string;
  choice: WrittenChoice;
}

/**
 * The comment that answers parked `key` of pull request `pr` (`null` on a
 * tracker's item, which has none) with `text`, as `writer` at `at`; a
 * structured answer's note line and payload fields from `structured`;
 * `via` marks an answer the dashboard's act route sent.
 */
export function answerComment(
  key: string,
  text: string,
  pr: number | null,
  writer: Writer,
  at: string,
  structured?: StructuredParts,
  via?: "hub",
): string {
  const envelope: Envelope = {
    kind: ANSWER_KIND,
    v: 1,
    key: `answer:${key}`,
    writer,
    at,
  };
  const note =
    structured?.note === undefined ? "" : `\n${noteLine(key, structured.note)}`;
  const where = {
    ...(pr === null ? {} : { pr }),
    ...(via === undefined ? {} : { via }),
  };
  const payload =
    structured === undefined
      ? where
      : {
          ...where,
          ...(structured.decision === undefined
            ? {}
            : { decision: structured.decision }),
          choice: structured.choice,
        };
  return `${answerLine(key, text)}${note}\n\n${ANSWER_OPEN}\n${encode(envelope, payload)}${ANSWER_CLOSE}`;
}

/**
 * `body` without its answer record, when it carries one that reads; as it
 * is otherwise, so a comment with any other hidden marker still carries it.
 */
export function withoutAnswerRecord(body: string): string {
  if (!body.includes(ANSWER_OPEN)) return body;
  const text = body.replaceAll("\r", "");
  const read = decodeMarker(text, ANSWER_MARKER, ANSWER_KIND);
  if (!read.ok || !matches(ANSWER_PAYLOAD_SHAPE, read.value.payload))
    return body;
  const start = text.indexOf(`${ANSWER_OPEN}\n`);
  const end = text.indexOf(ANSWER_CLOSE, start) + ANSWER_CLOSE.length;
  return `${text.slice(0, start)}${text.slice(end)}`.trimEnd();
}

/** Where `body`'s answer record opens, or `-1` when it has none. */
export function answerRecordStart(body: string): number {
  return body.indexOf(ANSWER_OPEN);
}

/** What the record of an answer `jig send` wrote says. */
export interface SentAnswer {
  /** The decision's key, as the record's key names it. */
  key: string;
  /** The login the sender wrote as. */
  login: string;
  /** The digest of the framing the person read; absent when the record names none. */
  decision?: string;
  choice?: WrittenChoice;
  /** `hub` when the dashboard's act route sent it; never proof that a person gave it. */
  via?: "hub";
}

function writtenChoice(value: unknown): WrittenChoice | undefined {
  return isRecord(value) &&
    typeof value.option === "string" &&
    (value.form === "approve" || value.form === "choose")
    ? { option: value.option, form: value.form }
    : undefined;
}

/**
 * The record `body` carries, when it reads and names its sender and the
 * digest of the sender's host; `null` otherwise, so a comment of any other
 * shape is never taken for a sent answer.
 */
export function readSentAnswer(body: string): SentAnswer | null {
  if (!body.includes(ANSWER_OPEN)) return null;
  const read = decodeMarker(body, ANSWER_MARKER, ANSWER_KIND);
  if (!read.ok || !matches(ANSWER_PAYLOAD_SHAPE, read.value.payload))
    return null;
  const { envelope, payload } = read.value;
  const { login, host } = envelope.writer;
  if (login === undefined || !HOST_DIGEST.test(host)) return null;
  const choice = writtenChoice(payload.choice);
  return {
    key: envelope.key.slice("answer:".length),
    login,
    ...(typeof payload.decision === "string"
      ? { decision: payload.decision }
      : {}),
    ...(choice === undefined ? {} : { choice }),
    ...(payload.via === "hub" ? { via: "hub" as const } : {}),
  };
}

/** The record's payload parts for a card's answer: a pick's choice, digest and note; a free answer has none. */
function cardAnswerParts(
  answer: CardAnswer,
  digest: string | undefined,
): StructuredParts | undefined {
  if (answer.kind === "free") return undefined;
  const note = answer.note?.trim() ?? "";
  return {
    choice: {
      option: answer.option,
      form: answer.recommended ? "approve" : "choose",
    },
    ...(digest === undefined ? {} : { decision: digest }),
    ...(note === "" ? {} : { note }),
  };
}

/**
 * One comment per decision a card answers, each the `drive-answer` record
 * `jig send` writes for its key: the answer line (and a pick's note line)
 * the card's Copy takes for that decision, then the record.
 */
export function cardAnswerComments(
  answers: ReadonlyArray<{ key: string; digest?: string; answer: CardAnswer }>,
  pr: number,
  writer: Writer,
  at: string,
): Array<{ key: string; body: string }> {
  return answers.map((a) => ({
    key: a.key,
    body: answerComment(
      a.key,
      cardAnswerText(a.answer, a.digest),
      pr,
      writer,
      at,
      cardAnswerParts(a.answer, a.digest),
    ),
  }));
}
