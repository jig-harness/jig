// Scope: notices that an agent's questions wait for a person. The stored
// questions are the record: which of them are news for a device is worked out
// at each pass and once more right before the send, so only the receipts are
// kept. A topic has no repository, so none of this asks for one. An answer that an
// agent reported from its chat is told too, so that its person can change it.
import { QUESTIONS_PATH, type QuestionsTold } from "@jig/protocol/web-push";
import { repositoriesWith } from "../core/viewer/access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { AskTimes, ToldReport } from "../storage/topic-asks.ts";
import type { PushCandidateEvent } from "./events.ts";
import type { PushStore, StoredPushSubscription } from "./store.ts";
import { TOPIC_NEWS_MS } from "./store-schema.ts";

const KIND = "topic-questions";
export type TopicPeople = Pick<
  RecoveredHubStorage,
  "findTopicPerson" | "belongsToTopic"
>;

/** The person's number in topics, null for somebody in no topic, and undefined
 * when the Hub cannot say. */
export type InTopics = string | null | undefined;

export async function inTopics(
  storage: TopicPeople,
  viewer: string,
): Promise<InTopics> {
  const found = await storage.findTopicPerson(viewer);
  if (!found.ok) return undefined;
  return found.value !== undefined && storage.belongsToTopic(found.value)
    ? found.value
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
  return person !== null && storage.belongsToTopic(person);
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

export interface TopicNoticeReads {
  readonly storage: Pick<
    RecoveredHubStorage,
    "questionsToTell" | "reportsToTell"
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
  const reports = reportNews(storage.reportsToTell(person, fromMs));
  if (asks.length === 0) return reports;
  const aside = putAside(person, nowMs);
  if (!aside) return reports;
  return [
    ...questionNews(
      asks.filter(({ askId }) => !aside.has(askId)),
      fromMs,
      nowMs,
    ),
    ...reports,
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
  const news = topicNews(reads, sub, person, nowMs);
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

/** What was asked, what is late and what was reported are told apart from each
 * other and from all other notices, so that a press leads to the questions. */
export const topicBatches = (
  events: readonly PushCandidateEvent[],
): PushCandidateEvent[][] =>
  [
    events.filter(
      ({ questions }) => questions && !questions.late && !questions.reported,
    ),
    events.filter(({ questions }) => questions?.late),
    events.filter(({ questions }) => questions?.reported),
  ].filter((batch) => batch.length > 0);
