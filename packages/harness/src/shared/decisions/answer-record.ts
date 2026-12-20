/**
 * A person's answer to a parked question as one pull-request comment, the
 * `drive-answer` record, written on the forge:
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
 * record envelope, which names the writer's login and host (as a digest,
 * like every record on the forge). A comment carrying any other hidden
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
 * One comment answers one key, so a card of several decisions is sent as
 * one comment per decision (`cardAnswerComments`).
 *
 * No `node:` import: the dashboard's page bundles it.
 */
import {
  type Envelope,
  decodeMarker,
  encode,
} from "../../../../../plugin/shared/records/envelope.ts";
import type { Writer } from "../../../../../plugin/shared/records/writer-shape.ts";
import { matches } from "../../../../../plugin/shared/shapes.ts";
import { ANSWER_PAYLOAD_SHAPE } from "../../../../../plugin/shared/records/marker-shapes.ts";
import {
  answerLine,
  type CardAnswer,
  cardAnswerText,
  noteLine,
  type WrittenChoice,
} from "../decision-card.ts";

/** The record's kind in the records registry. */
const ANSWER_KIND = "drive-answer";
/** The hidden marker the record sits in. */
const ANSWER_MARKER = "jig-send-answer";
const ANSWER_OPEN = `<!-- ${ANSWER_MARKER}`;
const ANSWER_CLOSE = "\n-->";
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
 * One comment per decision a card answers: the answer line (and a pick's
 * note line) the card's Copy takes for that decision, then its
 * `drive-answer` record.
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
