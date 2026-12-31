// Scope: what a person's page reads of the questions that agents asked them, and
// what the leading session reads of their answers. Words come only from the
// verified evidence, and an erased text is null.
import {
  type DecisionCard,
  MAX_LISTED_QUESTIONS,
  type ShownAnswer,
} from "@jig/protocol/decision-calls";
import {
  MAX_ANSWERS_READ,
  type TopicAnswers,
  type TopicEventKind,
} from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { eventBody } from "./source-events.ts";
import {
  aboutPartitions,
  answeredAsks,
  countWaitingAsks,
  type PersonAsk,
  personAsk,
  theirAsks,
  waitingAsks,
  inAnyTopic,
  newlyWaiting,
} from "./topic-asks.ts";
import { topicLook, type TopicReader } from "./topic-look.ts";
import {
  type HeadText,
  type JournalText,
  type QuestionText,
  type ReadText,
  shownWords,
} from "./topic-texts.ts";

const DAY_MS = 24 * 3_600_000;
/** The events that the leading session has to hear of. */
export const HEARD = sql`json_extract(body,'$.what') IN ('answered','own-words','explain')`;

/** A card with the numbers of people in place of names. */
export interface StoredCard
  extends Omit<DecisionCard, "answer" | "closedBy" | "laterUntilMs"> {
  readonly answer:
    | (Omit<ShownAnswer, "you" | "name"> & {
        readonly actor: string;
        /** Whether the person pressed it in Jig. */
        readonly pressed: boolean;
      })
    | null;
  /** Whether it waits for another question. */
  readonly waits: boolean;
  /** Who led the topic when it was asked. */
  readonly asker: string;
  /** The partitions in which its answerer needs the right to decide. */
  readonly about: readonly string[];
}
export interface StoredCards {
  readonly waiting: readonly StoredCard[];
  /** Whether more waits after these. What was settled comes with the last. */
  readonly more: boolean;
  readonly settled: readonly StoredCard[];
}

interface AnswerRow {
  readonly answer_no: bigint;
  readonly revision: bigint;
  readonly option_id: string;
  readonly actor: string;
  readonly how: string;
  readonly recorded_ms: bigint;
}

/** What nobody who leads the topic said to have received. */
export const countUnheard = (db: Queries, topicId: string, seen: number) =>
  storedInteger(
    first<{ n: bigint }>(
      db,
      sql`SELECT count(*) AS n FROM event_record WHERE p='work' AND family='topic-event'
        AND entity=${topicId} AND revision>${seen} AND ${HEARD}`,
    )?.n ?? 0,
    "unread answers",
  );

export function topicAnswerReads(
  read: Queries,
  now: () => number,
  readText: ReadText,
) {
  const { isErased, ofTopic } = topicLook(read);

  /** Whether the answer lies within what the leading session received. Its
   * event was written at the same moment as the answer. */
  function wasHeard(ask: PersonAsk, recordedAtMs: number): boolean {
    const events = read.all<{ revision: bigint; body: string }>(
      sql`SELECT revision,body FROM event_record WHERE p='work' AND family='topic-event'
        AND binding=${ask.topicId} AND occurred_ms=${recordedAtMs}`,
    );
    return events.some(({ revision, body }) => {
      const { what, number, answerNo } = eventBody(body);
      return (
        what === "answered" &&
        number === ask.number &&
        answerNo === ask.answerNo &&
        Number(revision) <= ask.seen
      );
    });
  }

  function answerOf(ask: PersonAsk): StoredCard["answer"] {
    const row = first<AnswerRow>(
      read,
      sql`SELECT answer_no,revision,option_id,actor,how,recorded_ms FROM ask_answer
        WHERE p='work' AND ask_id=${ask.askId} AND answer_no=${ask.answerNo}`,
    );
    if (!row) return null;
    const atMs = storedInteger(row.recorded_ms, "ask_answer.recorded_ms");
    return {
      answerNo: ask.answerNo,
      option: row.option_id,
      revision: storedInteger(row.revision, "ask_answer.revision", 1),
      actor: row.actor,
      pressed: row.how === "browser",
      atMs,
      received: wasHeard(ask, atMs),
    };
  }

  const citedBy = (askId: string) =>
    storedInteger(
      first<{ n: bigint }>(
        read,
        sql`SELECT (SELECT count(*) FROM ask_link
            WHERE p='work' AND ask_id=${askId} AND relation IN ('affects','blocks'))
          +(SELECT count(*) FROM subject_link
            WHERE p='work' AND entry_id=${askId} AND role='holds-up') AS n`,
      )?.n ?? 0,
      "references",
    );

  async function cardOf(ask: PersonAsk): Promise<RecoveryResult<StoredCard>> {
    const facts = readQuery(() => ({
      answer: ask.answerNo ? answerOf(ask) : null,
      cited: citedBy(ask.askId),
      about: aboutPartitions(read, ask.askId),
    }));
    const [head, text] = await Promise.all([
      readText<HeadText>(ask.head),
      readText<QuestionText>({
        objectId: ask.textObject,
        revision: 1,
        digest: ask.digest,
      }),
    ]);
    if (!head.ok) return head;
    if (!text.ok) return text;
    const { askId, topicId, number, revision, digest, state, policy } = ask;
    const { stopped, dueAtMs, askedAtMs, asker, device, answerNo, waits } = ask;
    return success({
      ...facts,
      askId,
      topicId,
      topicTitle: head.value?.title ?? null,
      number,
      revision,
      digest,
      state,
      policy,
      stopped,
      dueAtMs,
      askedAtMs,
      asker,
      device,
      answerNo,
      waits,
      words: text.value ? shownWords(text.value) : null,
    });
  }

  async function cardsOf(asks: readonly PersonAsk[]) {
    const cards: StoredCard[] = [];
    for (const card of await Promise.all(asks.map(cardOf))) {
      if (!card.ok) return card;
      cards.push(card.value);
    }
    return success(cards);
  }

  return {
    /** The question as this person stands to it now, without its words. */
    personQuestion: (person: string, askId: string): PersonAsk | undefined =>
      readQuery(() =>
        isErased(person) ? undefined : personAsk(read, person, askId),
      ),

    /** What waits for this person, from the mark `after` on, and at its end what
     * was answered in the last day; or the one question asked for. Undefined
     * for one that is not theirs to see. Whoever shows them asks
     * `questionsStill` right before that. */
    async personQuestions(
      person: string,
      { askId, after }: { readonly askId?: string; readonly after?: string },
    ): Promise<RecoveryResult<StoredCards | undefined>> {
      const found = readQuery(() => {
        if (isErased(person)) return undefined;
        const most = MAX_LISTED_QUESTIONS;
        if (askId === undefined) {
          // One more than is shown says whether the list goes on.
          const waiting = waitingAsks(read, person, most + 1, after);
          const more = waiting.length > most;
          return {
            waiting: waiting.slice(0, most),
            more,
            settled: more
              ? []
              : answeredAsks(read, person, now() - DAY_MS, most),
          };
        }
        const ask = personAsk(read, person, askId);
        return ask && { waiting: [], more: false, settled: [ask] };
      });
      if (!found) return success(undefined);
      const waiting = await cardsOf(found.waiting);
      if (!waiting.ok) return waiting;
      const settled = await cardsOf(found.settled);
      if (!settled.ok) return settled;
      return success({
        waiting: waiting.value,
        more: found.more,
        settled: settled.value,
      });
    },

    /** Which of these questions this person may see now, and how many wait for
     * them. Their words came from the log, and a topic can close meanwhile. */
    questionsStill: (person: string, askIds: readonly string[]) =>
      readQuery(() =>
        isErased(person)
          ? { theirs: new Set<string>(), waitingInAll: 0 }
          : {
              theirs: theirAsks(read, person, askIds),
              waitingInAll: countWaitingAsks(read, person),
            },
      ),

    /** What a notice may tell this person now, without any words. */
    questionsToTell: (person: string, sinceMs: number, nowMs: number) =>
      readQuery(() =>
        isErased(person) ? [] : newlyWaiting(read, person, sinceMs, nowMs),
      ),

    /** Whether the person belongs to a topic, in whatever role. */
    belongsToTopic: (person: string): boolean =>
      readQuery(() => !isErased(person) && inAnyTopic(read, person)),

    /** What the person did, in the order in which they did it. */
    readTopicAnswers: (reader: TopicReader, topicId: string, after?: number) =>
      ofTopic<"answers">(reader, topicId, async (topic) => {
        const from = after ?? topic.seen;
        const rows = readQuery(() =>
          read.all<{ revision: bigint; occurred_ms: bigint; body: string }>(
            sql`SELECT revision,occurred_ms,body FROM event_record
            WHERE p='work' AND family='topic-event' AND entity=${topicId}
              AND revision>${from} AND ${HEARD}
            ORDER BY revision LIMIT ${MAX_ANSWERS_READ + 1}`,
          ),
        );
        const entries: TopicAnswers["entries"][number][] = [];
        let through = from;
        for (const row of rows.slice(0, MAX_ANSWERS_READ)) {
          const body = eventBody(row.body) as unknown as AnswerEvent;
          through = storedInteger(row.revision, "event_record.revision", 1);
          const { what, number } = body;
          const at = {
            revision: through,
            atMs: storedInteger(row.occurred_ms, "event_record.occurred_ms"),
            number,
          };
          if (what === "answered") {
            const { answerNo, changes } = body;
            const option = await optionOf(topicId, body);
            if (!option.ok) return option;
            entries.push({ what, ...at, answerNo, changes, ...option.value });
          } else if (what === "own-words") {
            const { text: objectId, digest } = body;
            const text = await readText<JournalText>({
              objectId,
              revision: 1,
              digest,
            });
            if (!text.ok) return text;
            entries.push({ what, ...at, text: text.value?.text ?? null });
          } else entries.push({ what: "explain", ...at });
        }
        const more = rows.length > MAX_ANSWERS_READ;
        return success({ view: "answers", topicId, entries, through, more });
      }),
  };

  /** The chosen option as the agent named it, in the wording answered. */
  async function optionOf(
    topicId: string,
    { number, answerNo, option }: AnswerEvent,
  ) {
    const row = readQuery(() =>
      first<{ content_digest: string; text_object: string }>(
        read,
        sql`SELECT r.content_digest,r.text_object FROM ask a
          JOIN ask_answer w ON w.p=a.p AND w.ask_id=a.ask_id AND w.answer_no=${answerNo}
          JOIN ask_revision r ON r.p=a.p AND r.ask_id=a.ask_id AND r.revision=w.revision
          WHERE a.p='work' AND a.topic_id=${topicId} AND a.kind='decision' AND a.number=${number}`,
      ),
    );
    const erased = { option: null, name: null };
    if (!row) return success(erased);
    const text = await readText<QuestionText>({
      objectId: row.text_object,
      revision: 1,
      digest: row.content_digest,
    });
    if (!text.ok) return text;
    if (!text.value) return success(erased);
    const { question, optionKeys } = text.value;
    const id = optionKeys[option] ?? null;
    const chosen = question.wording.call.options.find((one) => one.id === id);
    return success({ option: id, name: chosen?.name ?? null });
  }
}

interface AnswerEvent {
  readonly what: TopicEventKind;
  readonly number: number;
  readonly answerNo: number;
  readonly changes: number | null;
  readonly option: string;
  readonly text: string;
  readonly digest: string;
}
