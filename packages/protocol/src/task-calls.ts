// Scope: the three calls by which a person works with their tasks on their own
// signed-in page: read them (`task.list`), say that one is done (`task.done`)
// and write to the agent about one (`task.tell`). They stand in no binding of a
// token, a host or a tool, so nobody but a person can say "done". A step is
// text: nothing here names a command, and no reply asks for one to be run.
// Outside the frozen Hub 1.0 contract, so an older Hub answers 404.
import { MAX_LISTED_QUESTIONS, MAX_TELL_CHARACTERS } from "./decision-calls.ts";
import { pageCall } from "./page-call.ts";
import {
  bool,
  closed,
  DIGEST_PATTERN,
  either,
  IDENTIFIER_PATTERN,
  listOf,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";
import { entryName, taskWords, words } from "./topic-calls.ts";
import { TOPIC_VALUES } from "./topic-values.ts";

export const TASK_LIST_PATH = "/feed/tasks/list";
export const TASK_DONE_PATH = "/feed/tasks/done";
export const TASK_TELL_PATH = "/feed/tasks/tell";
export const MAX_LISTED_TASKS = MAX_LISTED_QUESTIONS;

const id = text(IDENTIFIER_PATTERN);
const askId = text(/^ask_[0-9a-f]{32}$/);
const positive = safeInt(1);
const count = safeInt(0);
const epochMs = safeInt(0, 8_640_000_000_000_000);
const shown = nullable(text(/^/));

/** What the person read: the exact wording. */
const READ = { askId, revision: positive, digest: text(DIGEST_PATTERN) };
const KEYED = { idempotencyKey: id };

const listMark = text(/^[01]\.(?:-|[0-8]?[0-9]{1,15})\.ask_[0-9a-f]{32}$/);
const LIST = either(closed({ askId }), closed({}, { after: listMark }));
export type TaskList = ReadShape<typeof LIST>;

/** Why nobody can say of this task that it is done now. */
const TASK_CLOSED_BY = ["settled", "waits", "erased", "newer"] as const;
const done = closed({
  doneNo: positive,
  /** The version that was done. */
  revision: positive,
  you: bool,
  /** Whose word it is. Null for one's own and once the person was erased. */
  name: shown,
  /** The exact time of one's own word, and the day of somebody else's. */
  atMs: epochMs,
  /** Whether the agent that leads the topic said that it received this. */
  received: bool,
  /** The agent looked and opened the task again: when, and why. */
  reopened: nullable(closed({ atMs: epochMs, reason: shown })),
});
const CARD = closed({
  ...READ,
  topicId: text(/^topic_[0-9a-f]{32}$/),
  topicTitle: shown,
  number: positive,
  state: oneOf(TOPIC_VALUES.askStates),
  stopped: bool,
  dueAtMs: nullable(epochMs),
  askedAtMs: epochMs,
  device: oneOf(TOPIC_VALUES.devices),
  closedBy: nullable(oneOf(TASK_CLOSED_BY)),
  /** The last "done" of a person, or 0. */
  doneNo: count,
  done: nullable(done),
  /** The open questions and tasks that wait for this one. */
  blocks: listOf(entryName),
  words: taskWords,
});
export type TaskCard = ReadShape<typeof CARD>;
const LISTED = closed(
  {
    serverTimeMs: epochMs,
    /** What waits for this person, in the order in which to take it. */
    waiting: listOf(CARD, 0, MAX_LISTED_TASKS),
    /** How many wait in all. */
    waitingInAll: count,
    /** What was done in the last day. With an `askId` the task asked for. */
    settled: listOf(CARD, 0, MAX_LISTED_TASKS),
  },
  { next: listMark },
);
export type TasksListed = ReadShape<typeof LISTED>;

/** The task as the page showed it, with the last "done" that it knew of. */
const SEEN = { ...READ, doneSeen: count, ...KEYED };
const DONE = closed(SEEN);
export type TaskDone = ReadShape<typeof DONE>;
const RECORDED = closed({ askId, doneNo: positive, recordedAtMs: epochMs });
export type DoneReceipt = ReadShape<typeof RECORDED>;

const TELL = closed({ text: words(MAX_TELL_CHARACTERS), ...SEEN });
export type TaskTell = ReadShape<typeof TELL>;
const TOLD = closed({
  askId,
  tellId: text(/^tell_[0-9a-f]{32}$/),
  recordedAtMs: epochMs,
});
export type TaskTellReceipt = ReadShape<typeof TOLD>;

export const TASK_ROUTES = {
  "task.list": pageCall(
    "task.list",
    TASK_LIST_PATH,
    "read-idempotent",
    LIST,
    LISTED,
  ),
  "task.done": pageCall(
    "task.done",
    TASK_DONE_PATH,
    "keyed-replay",
    DONE,
    RECORDED,
  ),
  "task.tell": pageCall(
    "task.tell",
    TASK_TELL_PATH,
    "keyed-replay",
    TELL,
    TOLD,
  ),
} as const;
export type TaskCall = keyof typeof TASK_ROUTES;
