// Scope: what a person's page and the leading session read of tasks. Words come
// only from the verified evidence, and an erased text is null.
import { MAX_LISTED_TASKS, type TaskCard } from "@jig/protocol/task-calls";
import type { TaskWording } from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import {
  answeredAsks,
  countWaitingAsks,
  eventsAt,
  newlyOpenTasks,
  type PersonAsk,
  personAsk,
  theirAsks,
  theirWaiters,
  waitingAsks,
} from "./topic-asks.ts";
import { topicLook, type TopicReader } from "./topic-look.ts";
import { leftOutOf } from "./topic-newer.ts";
import { waitingFor } from "./topic-tasks.ts";
import type {
  HeadText,
  JournalText,
  ReadText,
  TaskText,
} from "./topic-texts.ts";

const DAY_MS = 24 * 3_600_000;

type ShownDone = NonNullable<TaskCard["done"]>;
/** A card with the numbers of people in place of names. */
export interface StoredTask extends Omit<TaskCard, "done" | "closedBy"> {
  readonly done:
    | (Omit<ShownDone, "you" | "name"> & { readonly actor: string })
    | null;
  readonly waits: boolean;
  /** Whether an entry of a newer release stops the answers in its topic. */
  readonly newer: boolean;
  /** Who led the topic when the task was added. */
  readonly asker: string;
}
export interface StoredTasks {
  readonly waiting: readonly StoredTask[];
  /** Whether more waits after these. What was done comes with the last. */
  readonly more: boolean;
  readonly settled: readonly StoredTask[];
}

interface DoneRow {
  readonly revision: bigint;
  readonly actor: string;
  readonly recorded_ms: bigint;
  readonly checked_ms: bigint | null;
}
type Done =
  | (Omit<NonNullable<StoredTask["done"]>, "received"> & {
      /** The revision of the event that says so. */
      readonly doneAt: number | undefined;
    })
  | null;
type TaskAsk = Pick<PersonAsk, "askId" | "topicId" | "number" | "answerNo">;

export function topicTaskReads(
  read: Queries,
  now: () => number,
  readText: ReadText,
) {
  const { isErased, ofTopic } = topicLook(read);

  /** The event of one step with a task, which was written at that moment. */
  const eventOf = (
    { topicId, number, answerNo }: TaskAsk,
    kind: "task-done" | "task-reopened",
    atMs: number,
  ) =>
    eventsAt(read, topicId, atMs).find(
      ({ body }) =>
        body.what === kind &&
        body.number === number &&
        body.answerNo === answerNo,
    );

  /** The last time that a person said it is done, and why it was opened again. */
  async function doneOf(task: TaskAsk): Promise<RecoveryResult<Done>> {
    if (!task.answerNo) return success(null);
    const { row, event, opened } = readQuery(() => {
      const found = first<DoneRow>(
        read,
        sql`SELECT revision,actor,recorded_ms,checked_ms FROM ask_answer
          WHERE p='work' AND ask_id=${task.askId} AND answer_no=${task.answerNo}`,
      );
      const openedAt = found?.checked_ms ?? null;
      return {
        row: found,
        event: found && eventOf(task, "task-done", Number(found.recorded_ms)),
        opened:
          openedAt === null
            ? undefined
            : eventOf(task, "task-reopened", Number(openedAt)),
      };
    });
    if (!row) return success(null);
    let reopened: ShownDone["reopened"] = null;
    if (row.checked_ms !== null) {
      const { text, digest } = opened?.body ?? {};
      const reason =
        typeof text === "string" && typeof digest === "string"
          ? await readText<JournalText>({ objectId: text, revision: 1, digest })
          : success(undefined);
      if (!reason.ok) return reason;
      reopened = {
        atMs: storedInteger(row.checked_ms, "ask_answer.checked_ms"),
        reason: reason.value?.text ?? null,
      };
    }
    return success({
      doneNo: task.answerNo,
      revision: storedInteger(row.revision, "ask_answer.revision", 1),
      actor: row.actor,
      atMs: storedInteger(row.recorded_ms, "ask_answer.recorded_ms"),
      doneAt: event?.revision,
      reopened,
    });
  }

  const shownDone = (
    { doneAt, ...done }: NonNullable<Done>,
    seen: number,
  ): StoredTask["done"] => ({
    ...done,
    // Whoever opened it again had read that it was done.
    received:
      done.reopened !== null || (doneAt !== undefined && doneAt <= seen),
  });

  const wordsOf = async (
    objectId: string,
    digest: string,
  ): Promise<RecoveryResult<TaskWording | null>> => {
    const text = await readText<TaskText>({ objectId, revision: 1, digest });
    return text.ok ? success(text.value?.task ?? null) : text;
  };

  async function cardOf(
    task: PersonAsk,
    newer = false,
  ): Promise<RecoveryResult<StoredTask>> {
    const done = await doneOf(task);
    if (!done.ok) return done;
    const [head, words] = await Promise.all([
      readText<HeadText>(task.head),
      wordsOf(task.textObject, task.digest),
    ]);
    if (!head.ok) return head;
    if (!words.ok) return words;
    const { askId, topicId, number, revision, digest, state } = task;
    const { stopped, dueAtMs, askedAtMs, asker, device, waits, seen } = task;
    return success({
      askId,
      topicId,
      topicTitle: head.value?.title ?? null,
      number,
      revision,
      digest,
      state,
      stopped,
      dueAtMs,
      askedAtMs,
      asker,
      device,
      waits,
      newer,
      doneNo: task.answerNo,
      done: done.value && shownDone(done.value, seen),
      blocks: readQuery(() => waitingFor(read, askId)),
      words: words.value,
    });
  }

  async function cardsOf(tasks: readonly PersonAsk[]) {
    const cards: StoredTask[] = [];
    const newer = readQuery(() =>
      leftOutOf(
        read,
        tasks.map(({ topicId, topicRevision }) => [topicId, topicRevision]),
      ),
    );
    for (const card of await Promise.all(
      tasks.map((task) =>
        cardOf(task, newer.get(task.topicId) === "no-answers"),
      ),
    )) {
      if (!card.ok) return card;
      cards.push(card.value);
    }
    return success(cards);
  }

  return {
    /** What waits for this person to do, from the mark `after` on, and at its
     * end what was done in the last day; or the one task asked for. Undefined
     * for one that is not theirs to see. Whoever shows them asks `tasksStill`
     * right before that. */
    async personTasks(
      person: string,
      { askId, after }: { readonly askId?: string; readonly after?: string },
    ): Promise<RecoveryResult<StoredTasks | undefined>> {
      const found = readQuery(() => {
        if (isErased(person)) return undefined;
        const most = MAX_LISTED_TASKS;
        if (askId === undefined) {
          // One more than is shown says whether the list goes on.
          const waiting = waitingAsks(read, person, most + 1, after, "task");
          const more = waiting.length > most;
          return {
            waiting: waiting.slice(0, most),
            more,
            settled: more
              ? []
              : answeredAsks(read, person, now() - DAY_MS, most, "task"),
          };
        }
        const task = personAsk(read, person, askId, "task");
        return task && { waiting: [], more: false, settled: [task] };
      });
      if (!found) return success(undefined);
      const waiting = await cardsOf(found.waiting);
      if (!waiting.ok) return waiting;
      const settled = await cardsOf(found.settled);
      if (!settled.ok) return settled;
      const { more } = found;
      return success({ waiting: waiting.value, more, settled: settled.value });
    },

    /** Which of these tasks this person may see now, and how many wait. */
    tasksStill: (person: string, askIds: readonly string[]) =>
      readQuery(() =>
        isErased(person)
          ? { theirs: new Set<string>(), waitingInAll: 0 }
          : {
              theirs: theirAsks(read, person, askIds, "task"),
              waitingInAll: countWaitingAsks(read, person, "task"),
            },
      ),

    /** What a notice may tell this person of tasks now, without any words. */
    tasksToTell: (person: string, sinceMs: number, nowMs: number) =>
      readQuery(() =>
        isErased(person) ? [] : newlyOpenTasks(read, person, sinceMs, nowMs),
      ),

    /** What waits for each of these tasks, as far as this person may see it now. */
    waitersStill: (person: string, askIds: readonly string[]) =>
      readQuery(() =>
        theirWaiters(read, person, isErased(person) ? [] : askIds),
      ),

    /** One task as a session reads it, with the last word of the person. */
    readTopicTask: (reader: TopicReader, topicId: string, number: number) =>
      ofTopic<"task">(reader, topicId, async (topic) => {
        const row = readQuery(() => {
          const found = first<{ ask_id: string }>(
            read,
            sql`SELECT ask_id FROM ask WHERE p='work' AND topic_id=${topicId}
              AND kind='task' AND number=${number}`,
          );
          return found && personAsk(read, reader.person, found.ask_id, "task");
        });
        if (!row) return success(undefined);
        const card = await cardOf(row);
        if (!card.ok) return card;
        const { askId, state, waits, stopped, askedAtMs, dueAtMs, device } =
          card.value;
        const { done, blocks, words, revision: version } = card.value;
        return success({
          view: "task",
          topicId,
          revision: topic.revision,
          askId,
          number,
          version,
          state,
          waits,
          askedAtMs,
          stopped,
          dueAtMs,
          device,
          done: done && {
            doneNo: done.doneNo,
            version: done.revision,
            atMs: done.atMs,
            reopened: done.reopened,
          },
          blocks,
          words,
        });
      }),
  };
}
