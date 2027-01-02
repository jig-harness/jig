// Scope: the four calls behind the pages of topics in a person's own signed-in
// browser: the list (`topic.list`), one topic (`topic.page`), one question of it
// (`topic.question`), and to archive a topic or take it back (`topic.archive`).
// They stand in no binding of a token, a host or a tool. What somebody may not
// see is answered like what does not exist, and a journal that they may not
// read is simply not in the reply. Outside the frozen Hub 1.0 contract, so an
// older Hub answers 404.
import { pageCall } from "./page-call.ts";
import {
  bool,
  closed,
  either,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";
import { LEFT_OUT, MAX_OPEN_QUESTIONS, questionWords } from "./topic-calls.ts";
import { TOPIC_VALUES } from "./topic-values.ts";

export const TOPIC_LIST_PATH = "/feed/topics/list";
export const TOPIC_PAGE_PATH = "/feed/topics/page";
export const TOPIC_QUESTION_PATH = "/feed/topics/question";
export const TOPIC_ARCHIVE_PATH = "/feed/topics/archive";
export const MAX_TOPICS_LISTED = 50;
export const MAX_SETTLED_LISTED = 20;
export const MAX_JOURNAL_LISTED = 20;
/** A question's words in a list. Its own page has them whole. */
export const MAX_LISTED_QUESTION_BYTES = 512;
export const MAX_TOPIC_PAGE_BYTES = 1024 * 1024;
/** How often an hour one topic is archived or taken back. It counts apart from
 * what agents write, so they can never use up the person's turn. */
export const MAX_ARCHIVINGS_PER_HOUR = 20;

const id = text(IDENTIFIER_PATTERN);
const topicId = text(/^topic_[0-9a-f]{32}$/);
const askId = text(/^ask_[0-9a-f]{32}$/);
const positive = safeInt(1);
const count = safeInt(0);
const epochMs = safeInt(0, 8_640_000_000_000_000);
/** Null where the words were erased. */
const shown = nullable(text(/^/));

const STATE = oneOf(["active", "archived"] as const);
/** Somebody who was only asked a question has it in the Inbox, and no page. */
const ROLE = oneOf(["owner", "may-lead", "member"] as const);
export type TopicRole = ReadShape<typeof ROLE>;
/** Whoever may read what the leading agent noted. */
export const readsJournal = (role: TopicRole): boolean => role !== "member";

/** A place in the list, sealed by the Hub. It still leads on when the topic
 * that stood there is gone or has changed. */
const place = text(/^[A-Za-z0-9_-]{1,400}$/);
/** `after` is the `next` of the page before. */
const LIST = closed({}, { archived: bool, after: place });
export type TopicList = ReadShape<typeof LIST>;
const LISTED = closed(
  {
    serverTimeMs: epochMs,
    /** The last changed first. */
    topics: listOf(
      closed({
        topicId,
        title: shown,
        role: ROLE,
        /** How many of its questions nobody answered yet. */
        waiting: count,
        /** In a topic of several people only the day, for a time could say when
         * one of them works. */
        changedAtMs: epochMs,
      }),
      0,
      MAX_TOPICS_LISTED,
    ),
    /** How many archived topics this person can open. */
    archivedInAll: count,
  },
  {
    /** Where the next page begins, if there is one. A page can be empty and have
     * a next one, where every topic on it closed while its title was read. */
    next: place,
  },
);
export type TopicsListed = ReadShape<typeof LISTED>;

const PAGE = closed(
  { topicId },
  {
    /** The next page of one part, after this number of a question or this
     * revision of an entry. */
    more: closed({
      part: oneOf(["settled", "journal"] as const),
      after: positive,
    }),
  },
);
export type TopicPageAsked = ReadShape<typeof PAGE>;

const line = text(/^/);
const brief = closed({
  nextAct: line,
  owed: line,
  running: line,
  cautions: line,
});
const who = {
  you: bool,
  /** Null for oneself, and once the person was erased. */
  name: shown,
};
const waiting = closed({
  askId,
  number: positive,
  question: shown,
  policy: oneOf(TOPIC_VALUES.policies),
  stopped: bool,
  dueAtMs: nullable(epochMs),
  /** The exact time only for whoever led when it was asked, and for everybody
   * else the day. */
  askedAtMs: epochMs,
  /** Whether it waits for the answer to another question. */
  waits: bool,
});
export type WaitingLine = ReadShape<typeof waiting>;
const settledLine = closed({
  number: positive,
  /** In the wording that was answered. */
  question: shown,
  state: oneOf(TOPIC_VALUES.askStates),
  answer: nullable(
    closed(
      {
        /** The name of the chosen option. */
        option: shown,
        ...who,
        /** The exact time of one's own answer, and the day of somebody else's. */
        atMs: epochMs,
      },
      /** Whether an agent reported it, for a page that asks with
       * `REPORTED_ANSWERS_HEADER`. */
      { reported: bool },
    ),
  ),
});
export type SettledLine = ReadShape<typeof settledLine>;
const settled = closed({
  /** The last settled first. */
  entries: listOf(settledLine, 0, MAX_SETTLED_LISTED),
  more: bool,
});
const journal = closed({
  /** The newest first. */
  entries: listOf(
    closed({ revision: positive, atMs: epochMs, text: shown }),
    0,
    MAX_JOURNAL_LISTED,
  ),
  more: bool,
});
export type JournalEntry = ReadShape<typeof journal>["entries"][number];
const ROOF = { serverTimeMs: epochMs, topicId, revision: positive, role: ROLE };
const SHOWN = closed(
  {
    view: literal("topic"),
    ...ROOF,
    title: shown,
    state: STATE,
    changedAtMs: epochMs,
    brief: nullable(brief),
    /** Whose agent leads, and since when. Null when nobody's does. */
    lead: nullable(closed({ ...who, sinceMs: epochMs })),
    /** When an agent last wrote to the topic. */
    reportedAtMs: nullable(epochMs),
    waiting: listOf(waiting, 0, MAX_OPEN_QUESTIONS),
    settled,
    settledInAll: count,
  },
  {
    journal,
    /** For a page that asks with `NEWER_ENTRIES_HEADER`. */
    leftOut: oneOf(LEFT_OUT),
  },
);
export type TopicPage = ReadShape<typeof SHOWN>;
const PAGED = either(
  SHOWN,
  closed({ view: literal("settled"), ...ROOF, settled }),
  closed({ view: literal("journal"), ...ROOF, journal }),
);
export type TopicPaged = ReadShape<typeof PAGED>;

const QUESTION = closed({ topicId, number: positive });
export type TopicQuestionAsked = ReadShape<typeof QUESTION>;
/** How an answer came to Jig. */
const HOW = oneOf(["browser", "chat", "reported", "machine"] as const);
const RECORD = closed({
  ...ROOF,
  topicTitle: shown,
  archived: bool,
  askId,
  number: positive,
  state: oneOf(TOPIC_VALUES.askStates),
  policy: oneOf(TOPIC_VALUES.policies),
  askedAtMs: epochMs,
  /** The wording below: the one that was answered, once there is an answer. */
  wording: positive,
  /** The newest wording. */
  newest: positive,
  words: questionWords,
  answer: nullable(
    closed({
      answerNo: positive,
      /** The key of the chosen option among `words.optionKeys`. */
      option: text(/^o[1-9][0-9]?$/),
      ...who,
      atMs: epochMs,
      how: HOW,
    }),
  ),
  /** The questions that took the place of this one. */
  replacedBy: listOf(positive),
  /** Whether it is this person who answers it, or changes the answer. */
  yours: bool,
});
export type TopicQuestionRecord = ReadShape<typeof RECORD>;

const ARCHIVE = closed({ topicId, archived: bool, idempotencyKey: id });
export type TopicArchive = ReadShape<typeof ARCHIVE>;
const ARCHIVED = closed({ topicId, archived: bool, revision: positive });
export type TopicArchived = ReadShape<typeof ARCHIVED>;

export const TOPIC_PAGE_ROUTES = {
  "topic.list": pageCall(
    "topic.list",
    TOPIC_LIST_PATH,
    "read-idempotent",
    LIST,
    LISTED,
  ),
  "topic.page": pageCall(
    "topic.page",
    TOPIC_PAGE_PATH,
    "read-idempotent",
    PAGE,
    PAGED,
  ),
  "topic.question": pageCall(
    "topic.question",
    TOPIC_QUESTION_PATH,
    "read-idempotent",
    QUESTION,
    RECORD,
  ),
  "topic.archive": pageCall(
    "topic.archive",
    TOPIC_ARCHIVE_PATH,
    "keyed-replay",
    ARCHIVE,
    ARCHIVED,
  ),
} as const;
export type TopicPageCall = keyof typeof TOPIC_PAGE_ROUTES;
