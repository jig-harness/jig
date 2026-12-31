// Scope: the four calls by which a person works with an agent's questions on
// their own signed-in page: read them (`decision.list`), answer one or change
// the answer (`decision.answer`), say something to the agent without answering
// (`decision.tell`) and put one aside (`decision.later`). They stand in no
// binding of a token, a host or a tool, so nobody but a person can answer.
// Outside the frozen Hub 1.0 contract, so an older Hub answers 404. The first
// answer needs a Hub that served the storage release before, as a topic does.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  closed,
  DIGEST_PATTERN,
  either,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  type ShapeReader,
  text,
} from "./rolling-upgrade/shape.ts";
import { questionWords, words } from "./topic-calls.ts";
import { TOPIC_VALUES } from "./topic-values.ts";

export const DECISION_LIST_PATH = "/feed/decisions/list";
export const DECISION_ANSWER_PATH = "/feed/decisions/answer";
export const DECISION_TELL_PATH = "/feed/decisions/tell";
export const DECISION_LATER_PATH = "/feed/decisions/later";
/** A person's own words, with room for what JSON adds to them. */
export const MAX_TELL_CHARACTERS = 4_000;
export const MAX_TELL_BYTES = 32 * 1024;
export const MAX_LISTED_QUESTIONS = 50;
export const MAX_DECISION_LIST_BYTES = 1024 * 1024;
/** What a person answers and says in an hour. Each stays in the permanent log. */
export const MAX_PERSON_WRITES_PER_HOUR = 240;
/** *Later* puts a question aside for this long, or until it is due. */
export const LATER_MS = 24 * 3_600_000;

const id = text(IDENTIFIER_PATTERN);
const askId = text(/^ask_[0-9a-f]{32}$/);
const optionKey = text(/^o[1-9][0-9]?$/);
const digest = text(DIGEST_PATTERN);
const positive = safeInt(1);
const count = safeInt(0);
const epochMs = safeInt(0, 8_640_000_000_000_000);
const shown = nullable(text(/^/));

/** What the person read: the exact wording with its evidence. */
const READ = { askId, revision: positive, digest };
const KEYED = { idempotencyKey: id };

/** Where the list goes on: right after the question that stood there last. It
 * says nothing of when that one was asked, which only its asker may know. */
const listMark = text(/^[01]\.(?:-|[0-8]?[0-9]{1,15})\.ask_[0-9a-f]{32}$/);
const LIST = either(closed({ askId }), closed({}, { after: listMark }));
export type DecisionList = ReadShape<typeof LIST>;

/** Why nobody can answer this question here now. */
export const CLOSED_BY = [
  "protected",
  "repository",
  "settled",
  "waits",
  "erased",
] as const;
const answer = closed({
  answerNo: positive,
  /** The Hub's key of the chosen option, in the wording that was answered. */
  option: optionKey,
  /** The wording that was answered. */
  revision: positive,
  you: bool,
  /** Whose answer it is. Null for one's own and once the person was erased. */
  name: shown,
  /** The exact time of one's own answer, and the day of somebody else's. */
  atMs: epochMs,
  /** Whether the agent that leads the topic said that it received this one. */
  received: bool,
});
export type ShownAnswer = ReadShape<typeof answer>;
const CARD = closed({
  ...READ,
  topicId: text(/^topic_[0-9a-f]{32}$/),
  topicTitle: shown,
  number: positive,
  state: oneOf(TOPIC_VALUES.askStates),
  policy: oneOf(TOPIC_VALUES.policies),
  stopped: bool,
  dueAtMs: nullable(epochMs),
  /** The exact time only for whoever led the topic when it was asked, and for
   * everybody else the day. */
  askedAtMs: epochMs,
  device: oneOf(TOPIC_VALUES.devices),
  closedBy: nullable(oneOf(CLOSED_BY)),
  answerNo: count,
  answer: nullable(answer),
  /** How many questions, issues and pull requests it blocks, affects or holds
   * up. */
  cited: count,
  laterUntilMs: nullable(epochMs),
  words: questionWords,
});
export type DecisionCard = ReadShape<typeof CARD>;
const LISTED = closed(
  {
    serverTimeMs: epochMs,
    /** What waits for this person, in the order in which to take it. */
    waiting: listOf(CARD, 0, MAX_LISTED_QUESTIONS),
    /** How many wait in all. */
    waitingInAll: count,
    /** What was answered in the last day, the last one first, as far as it
     * fits. It comes with the end of what waits. With an `askId` the question
     * asked for. */
    settled: listOf(CARD, 0, MAX_LISTED_QUESTIONS),
  },
  {
    /** While more waits: the `after` with which the list goes on. */
    next: listMark,
    /** The Hub cannot read which questions this person put aside, so all of
     * them stand here as if none were. */
    asideUnknown: literal(true),
  },
);
export type DecisionListed = ReadShape<typeof LISTED>;

const ANSWER = closed({
  ...READ,
  /** The answer that the page showed, or 0. A change names the one it changes. */
  answerSeen: count,
  option: optionKey,
  ...KEYED,
});
export type DecisionAnswer = ReadShape<typeof ANSWER>;
const ANSWERED = closed({
  askId,
  answerNo: positive,
  changes: nullable(positive),
  recordedAtMs: epochMs,
});
export type AnswerReceipt = ReadShape<typeof ANSWERED>;

/** An answered question takes words too, from somebody who saw the answer. */
const TOLD_ABOUT = { ...READ, answerSeen: count, ...KEYED };
const TELL = either(
  closed({
    act: literal("words"),
    text: words(MAX_TELL_CHARACTERS),
    ...TOLD_ABOUT,
  }),
  closed({ act: literal("explain"), ...TOLD_ABOUT }),
);
export type DecisionTell = ReadShape<typeof TELL>;
const TOLD = closed({
  askId,
  tellId: text(/^tell_[0-9a-f]{32}$/),
  recordedAtMs: epochMs,
});
export type TellReceipt = ReadShape<typeof TOLD>;

const LATER = closed({ askId, later: bool });
export type DecisionLater = ReadShape<typeof LATER>;
const PUT = closed({ askId, untilMs: nullable(epochMs) });
export type LaterReceipt = ReadShape<typeof PUT>;

/** One call that only a person's own page makes, on both of its listeners. */
function pageCall<const Name extends string, Asked, Answer>(
  name: Name,
  path: string,
  idempotencyClass: RouteBinding["idempotencyClass"],
  asked: ShapeReader<Asked>,
  answered: ShapeReader<Answer>,
) {
  const envelope = { kind: literal(name), v: literal(1), id };
  const request = closed({ ...envelope, payload: asked });
  const reply = closed({ ...envelope, replyTo: id, payload: answered });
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
    idempotencyClass,
    request: {
      kind: name,
      check: (value: unknown): value is ReadShape<typeof request> =>
        request(value, name).ok,
      schema: request.schema,
    },
    replies: [
      {
        kind: name,
        check: (value: unknown): value is ReadShape<typeof reply> =>
          reply(value, name).ok,
        schema: reply.schema,
      },
    ],
    deliveries: [],
  } as const satisfies RouteBinding;
}

export const DECISION_ROUTES = {
  "decision.list": pageCall(
    "decision.list",
    DECISION_LIST_PATH,
    "read-idempotent",
    LIST,
    LISTED,
  ),
  "decision.answer": pageCall(
    "decision.answer",
    DECISION_ANSWER_PATH,
    "keyed-replay",
    ANSWER,
    ANSWERED,
  ),
  "decision.tell": pageCall(
    "decision.tell",
    DECISION_TELL_PATH,
    "keyed-replay",
    TELL,
    TOLD,
  ),
  "decision.later": pageCall(
    "decision.later",
    DECISION_LATER_PATH,
    "state-idempotent",
    LATER,
    PUT,
  ),
} as const;
export type DecisionCall = keyof typeof DECISION_ROUTES;
