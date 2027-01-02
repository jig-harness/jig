// Scope: the five calls by which an agent works with a topic: write to it
// (`topic.write`), ask one to five questions in it (`decision.ask`), hand over a
// task (`task.write`), read it (`topic.read`) and wait for answers in it
// (`topic.wait`). Only a token that a person made for an agent makes them. An
// answer, sharing and "done" are a person's, so no message here has them. A
// `report` says what the token's own person answered in the agent's chat.
// Outside the frozen Hub 1.0 contract, so an older Hub answers 404. Before a Hub
// serves these calls, it has to have served the storage release (schema 14, and
// several texts in one entry of the recovery log), and a backup comes first.
// After the first topic it can go back to that release and to none before it.
import {
  bool,
  closed,
  described,
  either,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  recordOf,
  safeInt,
  type ShapeReader,
  text,
} from "./rolling-upgrade/shape.ts";
import { tokenCall } from "./token-call.ts";
import {
  MAX_ASK_BATCH,
  MAX_QUESTION_BYTES,
  TOPIC_VALUES,
} from "./topic-values.ts";

export const TOPIC_WRITE_PATH = "/feed/topics/write";
export const TOPIC_READ_PATH = "/feed/topics/read";
export const TOPIC_WAIT_PATH = "/feed/topics/wait";
export const DECISION_ASK_PATH = "/feed/decisions/ask";
export const TASK_WRITE_PATH = "/feed/tasks/write";
/** A command that knows tasks says so. To any other, the Hub tells what the
 * person did with a task in words, and leaves tasks out of the history. */
export const TASKS_HEADER = "x-jig-tasks";
/** A page or a command that can say that the Hub left out an entry of a topic,
 * because a newer Hub wrote it and this one does not know its kind. */
export const NEWER_ENTRIES_HEADER = "x-jig-newer-entries";
/** The whole request, as the listener takes it. */
export const MAX_TOPIC_WRITE_BYTES = 32 * 1024;
export const MAX_ASK_BYTES = 64 * 1024;
/** What the Hub keeps of the words of one question, and of all in one call:
 * five wordings of 8 KiB, and 8 KiB for what stands beside them. */
export const MAX_QUESTION_TEXT_BYTES = 12 * 1024;
export const MAX_ASK_TEXT_BYTES = 48 * 1024;
export const MAX_BRIEF_CHARACTERS = 6_000;
export const MAX_JOURNAL_CHARACTERS = 4_000;
export const MAX_TITLE_CHARACTERS = 256;
export const MAX_QUESTIONS_PER_HOUR = 60;
export const MAX_OPEN_QUESTIONS = 100;
export const MAX_TASKS_PER_HOUR = 60;
export const MAX_OPEN_TASKS = 100;
export const MAX_TASK_STEPS = 64;
/** What the Hub keeps of the words of one task. A whole request has a little
 * more room, so that a task over this is told its size. */
export const MAX_TASK_TEXT_BYTES = 24 * 1024;
export const MAX_REASON_CHARACTERS = 512;
/** Each write stays in the permanent log, so there is an end to these too. */
export const MAX_TOPIC_WRITES_PER_HOUR = 240;
export const MAX_TOPICS_PER_HOUR = 20;
/** About 250 tokens: the first reply to a session that goes on. */
export const MAX_RESUME_BYTES = 1_000;
export const MAX_FOUND_TOPICS = 20;
export const MAX_HISTORY = 50;
export const MAX_ANSWERS_READ = 20;
/** The answers that one message of a person can give. */
export const MAX_REPORTED = 20;
/** A message of the person as the agent quotes it. */
export const MAX_QUOTE_CHARACTERS = 4_000;
/** The longest that one `topic.wait` is held, as a poll of the feed. */
export const MAX_WAIT_HELD_MS = 30_000;
/** The highest first number that a topic goes on from. */
const MAX_FIRST_NUMBER = 1_000_000;

/** What a reader gets for a topic that is absent, and for one that is hidden. */
export const TOPIC_NOT_HERE =
  "This is not here. Either it does not exist, or it is not shared with you.";
/** What an agent gets for a topic of its person that was archived. */
export const TOPIC_ARCHIVED =
  "Your person archived this topic. It takes no writes and no questions until they take it back. Stop here.";
/** What every other token gets, before any topic is looked up. */
export const AGENT_TOKEN_NEEDED =
  "Only a token that a person made for an agent works with topics. That person makes one in Jig, signed in.";
export const NO_CHANGES = "No changes. Stop here.";
export const ANSWERS_UNREAD =
  "No changes, but your person's answers are unread. Read them with jig topic read answers.";
export const PERSON_REQUIRED = "Person required. Open Jig and sign in.";

const id = text(IDENTIFIER_PATTERN);
const TOPIC_ID = /^topic_[0-9a-f]{32}$/;
const LEAD_KEY = /^[A-Za-z0-9_-]{43}$/;
export const isLeadKey = (value: unknown): value is string =>
  typeof value === "string" && LEAD_KEY.test(value);
export const isTopicId = (value: unknown): value is string =>
  typeof value === "string" && TOPIC_ID.test(value);
const topicId = text(TOPIC_ID);
/** The last moment that a topic can have changed. */
export const MAX_TOPIC_MS = 8_640_000_000_000_000;
/** Where a search goes on: right after the topic that it names. The time takes
 * every moment up to the last, and only safe integers. */
const findMark = text(/^[0-8]?[0-9]{1,15}\.topic_[0-9a-f]{32}$/);
const askId = text(/^ask_[0-9a-f]{32}$/);
const batchId = text(/^batch_[0-9a-f]{32}$/);
const optionId = text(/^[A-Za-z0-9]{1,8}$/);
const leadKey = text(LEAD_KEY);
const positive = safeInt(1);
const count = safeInt(0);
const epochMs = safeInt(0, MAX_TOPIC_MS);

/** Somebody's words: not blank, and whole characters. */
export const words = (max: number): ShapeReader<string> =>
  described(
    (value, at) =>
      typeof value === "string" &&
      value.trim() !== "" &&
      value.length <= max &&
      value.isWellFormed()
        ? { ok: true, value }
        : { ok: false, at },
    () => ({ type: "string", pattern: "\\S", maxLength: max }),
  );
/** The same, where nothing to say is an answer too. */
const maybeWords = (max: number): ShapeReader<string> =>
  described(
    (value, at) =>
      typeof value === "string" && value.length <= max && value.isWellFormed()
        ? { ok: true, value }
        : { ok: false, at },
    () => ({ type: "string", maxLength: max }),
  );

const BRIEF_PARTS = {
  nextAct: maybeWords(MAX_BRIEF_CHARACTERS),
  owed: maybeWords(MAX_BRIEF_CHARACTERS),
  running: maybeWords(MAX_BRIEF_CHARACTERS),
  cautions: maybeWords(MAX_BRIEF_CHARACTERS),
};
const briefParts = closed(BRIEF_PARTS);
export type TopicBrief = ReadShape<typeof briefParts>;
const brief: ShapeReader<TopicBrief> = described(
  (value, at) => {
    const read = briefParts(value, at);
    if (!read.ok) return read;
    const { nextAct, owed, running, cautions } = read.value;
    return [nextAct, owed, running, cautions].join("").length <=
      MAX_BRIEF_CHARACTERS
      ? read
      : { ok: false, at };
  },
  () => ({
    ...briefParts.schema?.(),
    description: `The four parts together hold at most ${MAX_BRIEF_CHARACTERS} characters`,
  }),
);
export const EMPTY_BRIEF: TopicBrief = {
  nextAct: "",
  owed: "",
  running: "",
  cautions: "",
};

/** What every write of the lead names: the revision it read, and its lead. */
const LED = { topicId, revision: positive, term: positive, leadKey };
const KEYED = { idempotencyKey: id };

const reportedAnswers = listOf(
  closed({
    number: positive,
    /** The version that was asked. */
    version: positive,
    /** The option by the name that the agent gave it. */
    option: optionId,
  }),
  1,
  MAX_REPORTED,
);
/** What the person answered in the agent's chat: with a message, quoted here,
 * or by pressing an option in the agent's own dialog. It names nobody, because
 * it is always the token's own person. */
const report = either(
  closed({ answers: reportedAnswers, quote: words(MAX_QUOTE_CHARACTERS) }),
  closed({ answers: reportedAnswers, pressed: literal(true) }),
);
export type ReportedAnswers = ReadShape<typeof report>;
/** Why one answer of a report was left out, while the others count. */
export const REPORT_LEFT = [
  "protected",
  "answered",
  "closed",
  "changed",
  "waits",
  "erased",
  "repository",
] as const;
export type ReportLeft = (typeof REPORT_LEFT)[number];

const WRITES = {
  create: closed(
    { act: literal("create"), title: words(MAX_TITLE_CHARACTERS), ...KEYED },
    {
      brief,
      firstDecision: safeInt(1, MAX_FIRST_NUMBER),
      firstTask: safeInt(1, MAX_FIRST_NUMBER),
    },
  ),
  lead: closed({ act: literal("lead"), topicId, revision: positive, ...KEYED }),
  brief: closed({ act: literal("brief"), brief, ...LED, ...KEYED }),
  journal: closed({
    act: literal("journal"),
    text: words(MAX_JOURNAL_CHARACTERS),
    ...LED,
    ...KEYED,
  }),
  report: closed({ act: literal("report"), report, ...LED, ...KEYED }),
  /** The session received every answer up to this revision. It adds no event,
   * and saying it again, or less than before, changes nothing. */
  heard: closed({
    act: literal("heard"),
    topicId,
    term: positive,
    leadKey,
    through: positive,
    ...KEYED,
  }),
};
const WRITE = either(
  WRITES.create,
  WRITES.lead,
  WRITES.brief,
  WRITES.journal,
  WRITES.report,
  WRITES.heard,
);
export type TopicWrite = ReadShape<typeof WRITE>;

const RECEIPT = { topicId, revision: positive, term: positive };
const WRITTEN = closed(RECEIPT, {
  leadKey,
  /** With a report: the answers that were recorded, and those that were not. */
  reported: listOf(closed({ number: positive, answerNo: positive })),
  left: listOf(closed({ number: positive, why: oneOf(REPORT_LEFT) })),
});
export type TopicReceipt = ReadShape<typeof WRITTEN>;

const line = words(MAX_QUESTION_BYTES);
const lines = listOf(line);
/** `parked-decision/v1`, field by field, so that a refusal names the place. The
 * Hub adds the rules that no shape can say. */
const wording = closed(
  {
    schema: literal("parked-decision/v1"),
    class: line,
    call: closed({
      id: optionId,
      question: line,
      options: listOf(
        closed(
          { id: optionId, name: line, summary: line, pay: listOf(line, 1) },
          {
            tag: line,
            keep: lines,
            rightWhen: line,
            obligation: line,
            next: oneOf(["pass", "hold", "person"] as const),
            /** Left out, it is shown as not stated, and protects the question. */
            reversible: bool,
          },
        ),
        2,
        64,
      ),
      recommended: optionId,
      why: line,
    }),
    steps: lines,
    alreadyDone: line,
  },
  {
    facts: listOf(closed({ text: line, source: line })),
    interplay: listOf(closed({ from: line, to: line, text: line })),
    sheet: line,
  },
);
const note = words(256);
const effect = words(512);

/** One question. It goes to the topic's owner. What may be left out is shown as
 * not stated, and the Hub says whether the question is protected. */
const QUESTION = {
  wording,
  /** What an answer sets free, in the agent's words. */
  holdsUp: listOf(note, 0, 32),
  /** Whether named work stands still because of it. */
  stopped: bool,
  /** What happens after each option. */
  effects: recordOf(/^[A-Za-z0-9]{1,8}$/, effect, 64),
};
const STATED = {
  combinedOptions: recordOf(/^[A-Za-z0-9]{1,8}$/, listOf(optionId, 1, 64), 64),
  /** What it asks of a person. The Hub takes it only to protect more. */
  act: oneOf([
    "Merge",
    "Decide",
    "Authorize",
    "Reply",
    "Do",
    "Investigate",
  ] as const),
  dueAtMs: nullable(epochMs),
  device: nullable(oneOf(["phone", "computer"] as const)),
};
const question = closed(QUESTION, STATED);
export type AskedQuestion = ReadShape<typeof question>;

const ASK = closed({
  ...LED,
  ...KEYED,
  questions: listOf(question, 1, MAX_ASK_BATCH),
});
export type DecisionAsk = ReadShape<typeof ASK>;

/** Something to do that only a person can do. What the agent left out is shown
 * as not stated. */
const taskWording = closed(
  {
    title: words(MAX_TITLE_CHARACTERS),
    steps: listOf(effect, 1, MAX_TASK_STEPS),
  },
  {
    /** Where it is done. */
    place: note,
    /** About how long it takes. */
    minutes: safeInt(1, 10_080),
    /** How the person sees that it worked. */
    check: effect,
    /** What stands still until then, in the agent's words. */
    holdsUp: listOf(note, 1, 32),
  },
);
export type TaskWording = ReadShape<typeof taskWording>;
/** Null once the words were erased. */
export const taskWords = nullable(taskWording);
const task = closed(
  { wording: taskWording },
  {
    /** Whether named work stands still because of it. */
    stopped: bool,
    dueAtMs: STATED.dueAtMs,
    /** `phone` for a task that a phone is enough for. */
    device: STATED.device,
  },
);
export type AskedTask = ReadShape<typeof task>;
/** A question or a task of the topic, by the name that people give it. */
export const entryName = text(/^[DT][1-9][0-9]{0,8}$/);
const entryNames = listOf(entryName, 1, 20);

const TASK_WRITES = {
  add: closed(
    { act: literal("add"), task, ...LED, ...KEYED },
    {
      /** What waits for this task, and what this task waits for. */
      blocks: entryNames,
      after: entryNames,
    },
  ),
  /** Other words for an open task. A person who has the old ones open is told,
   * and can't say of those that it is done. */
  revise: closed({
    act: literal("revise"),
    number: positive,
    task,
    ...LED,
    ...KEYED,
  }),
  /** The session looked, and it is not done. The person reads the reason. */
  reopen: closed({
    act: literal("reopen"),
    number: positive,
    reason: words(MAX_REASON_CHARACTERS),
    ...LED,
    ...KEYED,
  }),
  withdraw: closed({
    act: literal("withdraw"),
    number: positive,
    ...LED,
    ...KEYED,
  }),
};
const TASK_WRITE = either(
  TASK_WRITES.add,
  TASK_WRITES.revise,
  TASK_WRITES.reopen,
  TASK_WRITES.withdraw,
);
export type TaskWrite = ReadShape<typeof TASK_WRITE>;
const TASK_WRITTEN = closed({
  ...RECEIPT,
  askId,
  number: positive,
  version: positive,
  state: oneOf(TOPIC_VALUES.askStates),
  /** The open questions and tasks that wait for this one now, or with a
   * withdrawal those that waited for it. */
  blocks: listOf(entryName),
});
export type TaskReceipt = ReadShape<typeof TASK_WRITTEN>;

const policy = oneOf(TOPIC_VALUES.policies);
const ASKED = closed({
  ...RECEIPT,
  batchId,
  asked: listOf(closed({ askId, number: positive, policy }), 1, MAX_ASK_BATCH),
});
export type AskReceipt = ReadShape<typeof ASKED>;

const READ = either(
  closed(
    { view: literal("find") },
    { title: words(MAX_TITLE_CHARACTERS), after: findMark },
  ),
  closed({ view: literal("resume"), topicId }, { since: positive }),
  closed({ view: literal("brief"), topicId }),
  closed(
    { view: literal("history"), topicId },
    { after: count, limit: safeInt(1, MAX_HISTORY) },
  ),
  closed({ view: literal("question"), topicId, number: positive }),
  closed({ view: literal("task"), topicId, number: positive }),
  /** Left out, `after` is what the leading session said that it received. One
   * beyond that goes on with what is unread, and any other reads all again. */
  closed({ view: literal("answers"), topicId }, { after: count }),
);
export type TopicRead = ReadShape<typeof READ>;

/** Null where the words were erased. */
const kept = nullable(maybeWords(MAX_BRIEF_CHARACTERS));
const waiting = closed({
  number: positive,
  question: kept,
  stopped: bool,
  policy,
  dueAtMs: nullable(epochMs),
});
export type WaitingQuestion = ReadShape<typeof waiting>;
/** The tasks that nobody did yet, for a command that knows them. */
const openTasks = closed({
  open: count,
  /** Those that wait for the person, in the order in which they see them. */
  waiting: listOf(positive, 0, 3),
});
const RESUMED = closed(
  {
    view: literal("resume"),
    topicId,
    revision: positive,
    title: kept,
    term: positive,
    nextAct: kept,
    /** Whether the next act stands here whole, or only in the brief. */
    cut: bool,
    open: count,
    stopping: count,
    /** How many answers and words of the person no session received yet. */
    unread: count,
    waiting: listOf(waiting, 0, 3),
  },
  { tasks: openTasks },
);
export type ResumedTopic = ReadShape<typeof RESUMED>;
const UNCHANGED = closed({
  view: literal("unchanged"),
  topicId,
  revision: positive,
  say: oneOf([NO_CHANGES, ANSWERS_UNREAD]),
  /** As in `resume`. Receiving answers lowers it without a new revision. */
  unread: count,
});
const FOUND = closed(
  {
    view: literal("find"),
    topics: listOf(
      closed({
        topicId,
        title: kept,
        revision: positive,
        changedAtMs: epochMs,
      }),
      0,
      MAX_FOUND_TOPICS,
    ),
    /** Whether there are topics that this search has not looked at. A reply can
     * be empty and say so, because one search reads a bounded list of titles. */
    more: bool,
  },
  /** With `more`: the `after` with which the same search goes on. */
  { next: findMark },
);
export type FoundTopics = ReadShape<typeof FOUND>;
const BRIEF = closed({
  view: literal("brief"),
  topicId,
  revision: positive,
  title: kept,
  brief: nullable(brief),
});
const WHAT = [
  "created",
  "lead-taken",
  "brief-written",
  "journal",
  "asked",
  "answered",
  "own-words",
  "explain",
] as const;
/** What happened to a task. Only a command that knows tasks reads these. */
export const TASK_EVENTS = [
  "task-added",
  "task-revised",
  "task-withdrawn",
  "task-reopened",
  "task-done",
  "task-words",
] as const;
/** Every kind of change. The Hub gives it, and no sender names one. An agent
 * hears of an archived topic in words instead, so a command that is older than
 * the last two kinds goes on reading. The rule for a new kind is in the schema
 * chapter of the design, under "A new kind of entry". */
export const TOPIC_EVENT_KINDS = [
  ...WHAT,
  ...TASK_EVENTS,
  "archived",
  "taken-back",
] as const;
export type TopicEventKind = (typeof TOPIC_EVENT_KINDS)[number];
/** What an agent reads in the history. */
export type TopicHistoryKind =
  | (typeof WHAT)[number]
  | (typeof TASK_EVENTS)[number];
/** What a topic says when entries of a newer Hub, whose kind this one does not
 * know, were left out: that it takes no answer until that Hub is back, or that
 * all they changed of what is open already shows here. */
export const LEFT_OUT = ["no-answers", "nothing-open"] as const;
export type LeftOut = (typeof LEFT_OUT)[number];
const HISTORY = closed(
  {
    view: literal("history"),
    topicId,
    revision: positive,
    entries: listOf(
      closed(
        {
          revision: positive,
          atMs: epochMs,
          what: oneOf([...WHAT, ...TASK_EVENTS]),
          term: positive,
        },
        { text: kept, numbers: listOf(positive, 1, MAX_ASK_BATCH) },
      ),
      0,
      MAX_HISTORY,
    ),
    more: bool,
  },
  /** Of the whole topic, for a command that asks with `NEWER_ENTRIES_HEADER`. */
  { leftOut: oneOf(LEFT_OUT) },
);
export type TopicHistory = ReadShape<typeof HISTORY>;
/** The words of a question with the options in the order in which a person sees
 * them, and the Hub's key for each option. Null once they were erased. */
export const questionWords = nullable(
  closed({
    wording,
    holdsUp: QUESTION.holdsUp,
    effects: QUESTION.effects,
    combinedOptions: STATED.combinedOptions,
    act: nullable(STATED.act),
    optionKeys: recordOf(/^o[1-9][0-9]?$/, optionId, 64),
  }),
);
export type QuestionWords = NonNullable<ReadShape<typeof questionWords>>;
const ONE = closed({
  view: literal("question"),
  topicId,
  revision: positive,
  askId,
  number: positive,
  state: oneOf(TOPIC_VALUES.askStates),
  policy,
  askedAtMs: epochMs,
  stopped: bool,
  dueAtMs: nullable(epochMs),
  device: oneOf(TOPIC_VALUES.devices),
  words: questionWords,
});
export type OneQuestion = ReadShape<typeof ONE>;
const ONE_TASK = closed({
  view: literal("task"),
  topicId,
  revision: positive,
  askId,
  number: positive,
  version: positive,
  state: oneOf(TOPIC_VALUES.askStates),
  /** Whether it waits for another entry that is still open. */
  waits: bool,
  askedAtMs: epochMs,
  stopped: bool,
  dueAtMs: nullable(epochMs),
  device: oneOf(TOPIC_VALUES.devices),
  /** When the person last said that it is done, which version they read, and
   * why the task was opened again after that, if it was. */
  done: nullable(
    closed({
      doneNo: positive,
      version: positive,
      atMs: epochMs,
      reopened: nullable(closed({ atMs: epochMs, reason: kept })),
    }),
  ),
  /** What waits for it. */
  blocks: listOf(entryName),
  words: taskWords,
});
export type OneTask = ReadShape<typeof ONE_TASK>;
const HEARD = {
  revision: positive,
  atMs: epochMs,
  number: positive,
};
const ANSWERS = closed({
  view: literal("answers"),
  topicId,
  /** What the person did after `after`, the first first. An answer that
   * `changes` another one takes its place. */
  entries: listOf(
    either(
      closed({
        what: literal("answered"),
        ...HEARD,
        answerNo: positive,
        changes: nullable(positive),
        /** The option as the agent named it. Null once its words were erased. */
        option: nullable(optionId),
        name: nullable(maybeWords(MAX_QUESTION_BYTES)),
      }),
      closed({ what: literal("own-words"), ...HEARD, text: kept }),
      closed({ what: literal("explain"), ...HEARD }),
      /** `number` is a task's here. */
      closed({ what: literal("task-done"), ...HEARD, doneNo: positive }),
      closed({ what: literal("task-words"), ...HEARD, text: kept }),
    ),
    0,
    MAX_ANSWERS_READ,
  ),
  /** Say `heard` with this revision once the entries arrived. */
  through: count,
  more: bool,
});
export type TopicAnswers = ReadShape<typeof ANSWERS>;
const SHOWN = either(
  RESUMED,
  UNCHANGED,
  FOUND,
  BRIEF,
  HISTORY,
  ONE,
  ONE_TASK,
  ANSWERS,
);
export type TopicShown = ReadShape<typeof SHOWN>;

/** What the leading session asks while it waits. */
const WAIT = closed(
  {
    topicId,
    term: positive,
    leadKey,
    /** The newest answer that the session knows of, as `newest` named it. */
    after: count,
    /** Zero asks for the state as it is now. */
    waitMs: safeInt(0, MAX_WAIT_HELD_MS),
  },
  /** The questions and the tasks that it waits for. With both left out, it is
   * everything of the topic. */
  {
    numbers: listOf(positive, 1, MAX_OPEN_QUESTIONS),
    tasks: listOf(positive, 1, MAX_OPEN_TASKS),
  },
);
export type TopicWait = ReadShape<typeof WAIT>;
/** The state of a wait. It holds no words: the answers are read with
 * `topic.read`, and `heard` says that they arrived. */
const WAITED = closed(
  {
    topicId,
    revision: positive,
    /** The last answer to what the session waits for that no session received
     * yet, by its revision. Zero, and null, when there is none. */
    newest: count,
    newestAtMs: nullable(epochMs),
    /** Everything of the person that no session received yet. */
    unread: count,
    /** Which of the questions are still open. */
    open: listOf(positive, 0, MAX_OPEN_QUESTIONS),
    serverTimeMs: epochMs,
    /** Above zero, the Hub held nothing, because too many wait. Ask again then. */
    againMs: count,
  },
  {
    /** Which of the tasks are still open, for a command that knows them. */
    openTasks: listOf(positive, 0, MAX_OPEN_TASKS),
  },
);
export type TopicWaited = ReadShape<typeof WAITED>;

export const TOPIC_ROUTES = {
  "topic.read": tokenCall(
    {
      name: "topic.read",
      method: "POST",
      path: TOPIC_READ_PATH,
      idempotencyClass: "read-idempotent",
    },
    READ,
    SHOWN,
  ),
  "topic.wait": tokenCall(
    {
      name: "topic.wait",
      method: "POST",
      path: TOPIC_WAIT_PATH,
      idempotencyClass: "read-idempotent",
    },
    WAIT,
    WAITED,
  ),
  "topic.write": tokenCall(
    {
      name: "topic.write",
      method: "POST",
      path: TOPIC_WRITE_PATH,
      idempotencyClass: "keyed-replay",
    },
    WRITE,
    WRITTEN,
  ),
  "decision.ask": tokenCall(
    {
      name: "decision.ask",
      method: "POST",
      path: DECISION_ASK_PATH,
      idempotencyClass: "keyed-replay",
    },
    ASK,
    ASKED,
  ),
  "task.write": tokenCall(
    {
      name: "task.write",
      method: "POST",
      path: TASK_WRITE_PATH,
      idempotencyClass: "keyed-replay",
    },
    TASK_WRITE,
    TASK_WRITTEN,
  ),
} as const;

interface Message<Name, Payload> {
  readonly kind: Name;
  readonly v: 1;
  readonly id: string;
  readonly payload: Payload;
}
type Reply<Name, Payload> = Message<Name, Payload> & {
  readonly replyTo: string;
};
export type TopicCalls = {
  "topic.read": {
    request: Message<"topic.read", TopicRead>;
    reply: Reply<"topic.read", TopicShown>;
  };
  "topic.wait": {
    request: Message<"topic.wait", TopicWait>;
    reply: Reply<"topic.wait", TopicWaited>;
  };
  "topic.write": {
    request: Message<"topic.write", TopicWrite>;
    reply: Reply<"topic.write", TopicReceipt>;
  };
  "decision.ask": {
    request: Message<"decision.ask", DecisionAsk>;
    reply: Reply<"decision.ask", AskReceipt>;
  };
  "task.write": {
    request: Message<"task.write", TaskWrite>;
    reply: Reply<"task.write", TaskReceipt>;
  };
};

const PAYLOADS = {
  "topic.read": READ,
  "topic.wait": WAIT,
  "topic.write": WRITE,
  "decision.ask": ASK,
  "task.write": TASK_WRITE,
} as const;

/** Where a payload is not as the call takes it, for a command to say so before
 * it asks the Hub. The Hub checks the same again. */
export function topicPayloadProblem(
  name: keyof TopicCalls,
  payload: unknown,
): string | undefined {
  const act = typeof payload === "object" && Object(payload).act;
  // The shape of the act that was asked for names the place in it.
  const acts: Readonly<Record<string, ShapeReader<unknown>>> =
    name === "topic.write" ? WRITES : name === "task.write" ? TASK_WRITES : {};
  const shape: ShapeReader<unknown> =
    (Object.hasOwn(acts, String(act)) && acts[String(act)]) || PAYLOADS[name];
  const read = shape(payload, "payload");
  return read.ok ? undefined : read.at.replace(/^payload\.?/, "") || "payload";
}
