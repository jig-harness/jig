// Scope: notices that an agent's questions wait for a person. The stored
// questions are the record: which of them are news for a device is worked out
// at each pass and once more right before the send, so only the receipts are
// kept. A topic has no repository, so none of this asks for one. An answer that an
// agent reported from its chat is told too, so that its person can change it.
import {
  QUESTIONS_PATH,
  type QuestionsTold,
  TASKS_PATH,
} from "@jig/protocol/web-push";
import { repositoriesWith } from "../core/viewer/access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { AskTimes, TaskTimes, ToldReport } from "../storage/topic-asks.ts";
import type { PushCandidateEvent } from "./events.ts";
import type { PushStore, StoredPushSubscription } from "./store.ts";
import { TOPIC_NEWS_MS } from "./store-schema.ts";

const KIND = "topic-questions";
export type TopicPeople = Pick<
  RecoveredHubStorage,
  "findTopicPerson" | "belongsToTopic"
>;

/** How long a read of topics may fail before its pass asks for no more. */
const SLOW_FAILURE_MS = 500;
/** The failures of such reads, with how long each took. */
const failedReads = new WeakMap<object, number>();

/** The failure stays what it was. `TopicLooks` only knows it again. */
export function readTopics<Found>(read: () => Found): Found {
  const fromMs = performance.now();
  try {
    return read();
  } catch (error) {
    if (error instanceof Error)
      failedReads.set(error, performance.now() - fromMs);
    throw error;
  }
}

/** How the passes look into topics, so that a read that fails for one device
 * keeps no other from its notices. */
export class TopicLooks {
  /** The devices left out with their persons, the last one at the end. */
  readonly #leftOut = new Map<string, string>();
  readonly #failedNow = new Set<string>();
  readonly #isAbandoned: () => boolean;
  #isOver = false;

  constructor(isAbandoned: () => boolean) {
    this.#isAbandoned = isAbandoned;
  }

  /** Whether a read of this pass failed. */
  get hasFailed(): boolean {
    return this.#failedNow.size > 0;
  }

  /** The devices of a new pass in the order in which they get their notices.
   * After a read without an answer the Hub's store can refuse all others for a
   * while. So devices that want questions first get what else waits for them,
   * without a read of topics, and are looked at again after all others. A person
   * for whom it failed before comes last, and of those the one asked longest ago
   * begins. */
  *begin(
    subs: readonly StoredPushSubscription[],
  ): Generator<readonly StoredPushSubscription[], void> {
    this.#failedNow.clear();
    const present = new Set(subs.map(({ subscriptionId }) => subscriptionId));
    const late = new Map<string, StoredPushSubscription[]>();
    for (const [id, viewer] of this.#leftOut) {
      if (!present.has(id)) this.#leftOut.delete(id);
      late.delete(viewer);
      late.set(viewer, []);
    }
    const others: StoredPushSubscription[] = [];
    const asking: StoredPushSubscription[] = [];
    for (const sub of subs) {
      const isAsking =
        sub.eventKinds.includes(KIND) || this.#leftOut.has(sub.subscriptionId);
      const group = isAsking ? (late.get(sub.viewer) ?? asking) : others;
      group.push(sub);
    }
    const last = [...late.values()].flat();
    this.#isOver = true;
    yield [...asking, ...last];
    this.#isOver = false;
    yield others;
    yield asking;
    yield last;
  }

  /** The person's number, or undefined while the pass asks for no topics: at its
   * beginning, and once a read kept it waiting for nothing. Many devices must not
   * wait one after the other. */
  async person(ask: () => Promise<InTopics>): Promise<InTopics> {
    if (this.#isOver) return undefined;
    const fromMs = performance.now();
    const person = await ask();
    if (person === undefined) this.#endAfter(performance.now() - fromMs);
    return person;
  }

  /** Looks at one device. When a read of topics fails for it, it hears nothing
   * more in this pass, and this gives undefined. Any other failure is not for
   * here. */
  async at<Found>(
    { subscriptionId, viewer }: StoredPushSubscription,
    look: () => Promise<Found>,
  ): Promise<Found | undefined> {
    try {
      const found = await look();
      // A failed read right before a send ends only that send.
      if (!this.#isOver && !this.#failedNow.has(subscriptionId))
        this.#leftOut.delete(subscriptionId);
      return found;
    } catch (error) {
      const tookMs =
        error instanceof Error ? failedReads.get(error) : undefined;
      if (tookMs === undefined || this.#isAbandoned()) throw error;
      this.#endAfter(tookMs);
      this.#failedNow.add(subscriptionId);
      this.#leftOut.delete(subscriptionId);
      this.#leftOut.set(subscriptionId, viewer);
      return undefined;
    }
  }

  #endAfter(tookMs: number): void {
    if (tookMs >= SLOW_FAILURE_MS) this.#isOver = true;
  }
}

/** The person's number in topics, null for somebody in no topic, and undefined
 * when the Hub cannot say. */
export type InTopics = string | null | undefined;

export async function inTopics(
  storage: TopicPeople,
  viewer: string,
): Promise<InTopics> {
  const found = await storage.findTopicPerson(viewer);
  if (!found.ok) return undefined;
  const number = found.value;
  return number !== undefined &&
    readTopics(() => storage.belongsToTopic(number))
    ? number
    : null;
}

/** Whether a device keeps its place, for a person whose access stands: they
 * read a repository or belong to a topic. Undefined when that cannot be told
 * now, and then nothing is sent and nothing is removed. */
export function keepsDevice(
  grant: LiveViewerGrant,
  storage: Pick<TopicPeople, "belongsToTopic">,
  person: InTopics,
): boolean | undefined {
  if (repositoriesWith(grant, "work.read").length > 0) return true;
  if (person === undefined) return undefined;
  return person !== null && readTopics(() => storage.belongsToTopic(person));
}

/** Whether the number in topics decides anything for this device. */
export const needsTopics = (
  sub: StoredPushSubscription,
  grant: LiveViewerGrant | undefined,
): boolean =>
  sub.eventKinds.includes(KIND) ||
  (grant !== undefined && repositoriesWith(grant, "work.read").length === 0);

const told = (
  dedupKey: string,
  questions: QuestionsTold,
): PushCandidateEvent => ({
  workId: dedupKey,
  kind: KIND,
  dedupKey,
  repoId: "",
  path: QUESTIONS_PATH,
  serial: 0,
  questions,
});

/** One notice for each call that asked, and one reminder for each question
 * whose time ran out, as far as they came after `fromMs`. */
export function questionNews(
  asks: readonly AskTimes[],
  fromMs: number,
  nowMs: number,
): PushCandidateEvent[] {
  const calls = new Map<string, number>();
  const late: PushCandidateEvent[] = [];
  for (const { askId, batchId, askedAtMs, dueAtMs } of asks) {
    if (askedAtMs >= fromMs) calls.set(batchId, (calls.get(batchId) ?? 0) + 1);
    // One whose time was already past when it was asked is no reminder.
    if (
      dueAtMs !== null &&
      dueAtMs > askedAtMs &&
      dueAtMs >= fromMs &&
      dueAtMs <= nowMs
    )
      late.push(told(`topic-due:${askId}`, { count: 1, late: true }));
  }
  return [
    ...[...calls].map(([batchId, count]) =>
      told(`topic-asked:${batchId}`, { count, late: false }),
    ),
    ...late,
  ];
}

/** What was reported, each answer by its own number: two reports can have one
 * time. An answer that its person changed since then is no part of it any more.
 * All that one pass finds goes into one notice. */
export const reportNews = (
  reports: readonly ToldReport[],
): PushCandidateEvent[] =>
  reports.map(({ askId, answerNo }) =>
    told(`topic-reported:${askId}:${answerNo}`, {
      count: 1,
      late: false,
      reported: true,
    }),
  );

/** One notice for each time that a task began to wait for its person, added or
 * opened again, and one reminder once its time ran out. */
function taskNews(
  tasks: readonly TaskTimes[],
  fromMs: number,
  nowMs: number,
): PushCandidateEvent[] {
  const aTask = (dedupKey: string, late: boolean): PushCandidateEvent => ({
    ...told(dedupKey, { count: 1, late }),
    path: TASKS_PATH,
    areTasks: true,
  });
  return tasks.flatMap(({ askId, doneNo, openSinceMs, askedAtMs, dueAtMs }) => [
    ...(openSinceMs >= fromMs
      ? [aTask(`topic-task:${askId}:${doneNo}`, false)]
      : []),
    // One whose time was already past when it was added is no reminder.
    ...(dueAtMs !== null &&
    dueAtMs > askedAtMs &&
    dueAtMs >= fromMs &&
    dueAtMs <= nowMs
      ? [aTask(`topic-task-due:${askId}:${dueAtMs}`, true)]
      : []),
  ]);
}

export interface TopicNoticeReads {
  readonly storage: Pick<
    RecoveredHubStorage,
    "questionsToTell" | "reportsToTell" | "tasksToTell"
  >;
  /** Until when this person put questions aside, undefined when that cannot be
   * read now. Then nothing is told of any, and the next pass looks again. */
  readonly putAside: (
    person: string,
    nowMs: number,
  ) => ReadonlyMap<string, number> | undefined;
}

/** What waits for the person asked, and what was reported as their answer, that
 * was not there before this device wanted to hear of it. */
export function topicNews(
  { storage, putAside }: TopicNoticeReads,
  sub: StoredPushSubscription,
  person: InTopics,
  nowMs: number,
): PushCandidateEvent[] {
  if (!person || !sub.eventKinds.includes(KIND) || sub.topicsFromMs === null)
    return [];
  const fromMs = Math.max(sub.topicsFromMs, nowMs - TOPIC_NEWS_MS);
  const asks = storage.questionsToTell(person, fromMs, nowMs);
  const others = [
    ...reportNews(storage.reportsToTell(person, fromMs)),
    ...taskNews(storage.tasksToTell(person, fromMs, nowMs), fromMs, nowMs),
  ];
  if (asks.length === 0) return others;
  const aside = putAside(person, nowMs);
  if (!aside) return others;
  return [
    ...questionNews(
      asks.filter(({ askId }) => !aside.has(askId)),
      fromMs,
      nowMs,
    ),
    ...others,
  ];
}

/** What is there at the moment in which a device begins to hear of questions.
 * A time alone cannot tell it from what comes later in the same millisecond. */
export const newsBefore = (
  storage: TopicNoticeReads["storage"],
  person: InTopics,
  nowMs: number,
): readonly string[] =>
  person
    ? [
        ...questionNews(
          storage.questionsToTell(person, nowMs, nowMs),
          nowMs,
          nowMs,
        ),
        ...reportNews(storage.reportsToTell(person, nowMs)),
        ...taskNews(storage.tasksToTell(person, nowMs, nowMs), nowMs, nowMs),
      ].map(({ dedupKey }) => dedupKey)
    : [];

export function untoldNews(
  reads: TopicNoticeReads & {
    readonly store: Pick<PushStore, "filterUndelivered">;
  },
  sub: StoredPushSubscription,
  person: InTopics,
  nowMs: number,
): PushCandidateEvent[] {
  const news = readTopics(() => topicNews(reads, sub, person, nowMs));
  if (news.length === 0) return news;
  const untold = new Set(
    reads.store.filterUndelivered(
      sub.subscriptionId,
      news.map(({ dedupKey }) => dedupKey),
    ),
  );
  return news.filter(({ dedupKey }) => untold.has(dedupKey));
}

/** Whether every one of these still says what is so. A number that changed
 * since is not sent; the next pass says the new one. */
export function stillNews(
  events: readonly PushCandidateEvent[],
  now: readonly PushCandidateEvent[],
): boolean {
  const counts = new Map(
    now.map(({ dedupKey, questions }) => [dedupKey, questions?.count]),
  );
  return events.every(
    ({ dedupKey, questions }) =>
      questions !== undefined && counts.get(dedupKey) === questions.count,
  );
}

/** What was asked, what is late, what was reported and what is to be done are
 * told apart from each other and from all other notices, so that a press leads to the questions. */
export const topicBatches = (
  events: readonly PushCandidateEvent[],
): PushCandidateEvent[][] =>
  [
    ...[false, true].flatMap((tasks) => {
      const some = events.filter(({ areTasks = false }) => areTasks === tasks);
      return [
        some.filter(
          ({ questions }) =>
            questions && !questions.late && !questions.reported,
        ),
        some.filter(({ questions }) => questions?.late),
        some.filter(({ questions }) => questions?.reported),
      ];
    }),
  ].filter((batch) => batch.length > 0);
