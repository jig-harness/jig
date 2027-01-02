// Scope: what a person's page reads of the questions that agents asked them, and
// what the leading session reads of their answers. Words come only from the
// verified evidence, and an erased text is null.
import {
  type DecisionCard,
  MAX_LISTED_QUESTIONS,
  type ShownAnswer,
  type ShownReport,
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
  eventsAt,
  type PersonAsk,
  personAsk,
  theirAsks,
  waitingAsks,
  inAnyTopic,
  newlyReported,
  newlyWaiting,
} from "./topic-asks.ts";
import { topicLook, type TopicReader } from "./topic-look.ts";
import { leftOutOf } from "./topic-newer.ts";
import type { TopicRow } from "./topic-rows.ts";
import {
  type HeadText,
  type JournalText,
  type QuestionText,
  type ReadText,
  shownWords,
} from "./topic-texts.ts";

const DAY_MS = 24 * 3_600_000;
/** What the person did. */
const DONE = sql`json_extract(body,'$.what') IN ('answered','own-words','explain','task-done','task-words')`;
const NOT_REPORTED = sql`json_extract(body,'$.reported') IS NULL`;
/** Whether the answer still counts. Once its person changed it, only the change
 * says what is so. */
const STANDS = sql`EXISTS (SELECT 1 FROM ask a WHERE a.p='work' AND a.topic_id=entity
  AND a.kind='decision' AND a.number=json_extract(body,'$.number') AND a.answer_no=json_extract(body,'$.answerNo'))`;
/** What of that no session received yet, for the one that leads in this term. A
 * session is not told what it reported itself. What it confirms after that says
 * nothing of its report, so that stays news to those after it while it counts. */
export const newsFor = ({
  topicId,
  seen,
  term,
}: Pick<TopicRow, "topicId" | "seen" | "term">) =>
  sql`entity=${topicId} AND revision>${seen} AND ${DONE}
    AND (${NOT_REPORTED} OR (json_extract(body,'$.term')<>${term} AND ${STANDS}))
    AND NOT EXISTS (SELECT 1 FROM topic_lead l
      WHERE l.p='work' AND l.topic_id=entity AND l.seen_seq>=event_record.revision
        AND (${NOT_REPORTED} OR json_extract(body,'$.term')<>l.term))`;

/** Where the session of the next term begins: where the one before it stopped,
 * or before the first report in there that no session received. */
export function seenByNext(
  db: Queries,
  { topicId, seen, term }: Pick<TopicRow, "topicId" | "seen" | "term">,
): number {
  const row = first<{ revision: bigint }>(
    db,
    sql`SELECT revision FROM event_record WHERE p='work' AND family='topic-event'
      AND ${newsFor({ topicId, seen: 0, term: term + 1 })} AND revision<=${seen}
      ORDER BY revision LIMIT 1`,
  );
  return row
    ? storedInteger(row.revision, "event_record.revision", 1) - 1
    : seen;
}

type Entry = TopicAnswers["entries"][number];

/** What a command that knows no tasks hears of one. Its person said it, so it
 * may not be lost, and it must not pass for the answer to a question. */
function withoutTasks(entry: Entry): Entry {
  const { what, revision, atMs, number } = entry;
  if (what !== "task-done" && what !== "task-words") return entry;
  const said =
    what === "task-done"
      ? "your person said that it is done."
      : `your person wrote: ${entry.text ?? "(erased)"}`;
  const text = `About task T${number}, which is no question: ${said}`;
  return { what: "own-words", revision, atMs, number, text };
}

/** A card with the numbers of people in place of names. */
export interface StoredCard
  extends Omit<DecisionCard, "answer" | "closedBy" | "laterUntilMs"> {
  readonly answer:
    | (Omit<ShownAnswer, "you" | "name" | "reported"> & {
        readonly actor: string;
        /** Whether the person pressed it in Jig. */
        readonly pressed: boolean;
        /** An answer that an agent reported, as this person may see it. */
        readonly reported?: ShownReport;
      })
    | null;
  /** Whether it waits for another question. */
  readonly waits: boolean;
  /** Whether an entry of a newer release stops the answers in its topic. */
  readonly newer: boolean;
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
export const countUnheard = (
  db: Queries,
  topic: Pick<TopicRow, "topicId" | "seen" | "term">,
) =>
  storedInteger(
    first<{ n: bigint }>(
      db,
      sql`SELECT count(*) AS n FROM event_record WHERE p='work' AND family='topic-event'
        AND ${newsFor(topic)}`,
    )?.n ?? 0,
    "unread answers",
  );

export function topicAnswerReads(
  read: Queries,
  now: () => number,
  readText: ReadText,
) {
  const { isErased, ofTopic } = topicLook(read);

  /** The event of the answer that counts, which was written at the same moment. */
  function eventOf(ask: PersonAsk, recordedAtMs: number) {
    return eventsAt(read, ask.topicId, recordedAtMs)
      .map(({ revision, body }) => ({
        revision,
        body: body as unknown as AnswerEvent,
      }))
      .find(
        ({ body: { what, number, answerNo } }) =>
          what === "answered" &&
          number === ask.number &&
          answerNo === ask.answerNo,
      );
  }

  /** What the agent said that the person wrote or pressed. Only the author and
   * the topic's owner hear even whether there is a message: it may answer
   * questions that the others do not see. */
  async function reportFor(
    person: string,
    ask: PersonAsk,
    actor: string,
    { quote, digest }: Partial<AnswerEvent>,
  ): Promise<RecoveryResult<ShownReport>> {
    if (person !== actor && !ask.owns)
      return success({ from: "hidden", quote: null });
    if (quote === undefined || digest === undefined)
      return success({ from: "dialog", quote: null });
    const text = await readText<JournalText>({
      objectId: quote,
      revision: 1,
      digest,
    });
    return text.ok
      ? success({ from: "message", quote: text.value?.text ?? null })
      : text;
  }

  async function answerOf(
    person: string,
    ask: PersonAsk,
  ): Promise<RecoveryResult<StoredCard["answer"]>> {
    const { row, event } = readQuery(() => {
      const found = first<AnswerRow>(
        read,
        sql`SELECT answer_no,revision,option_id,actor,how,recorded_ms FROM ask_answer
        WHERE p='work' AND ask_id=${ask.askId} AND answer_no=${ask.answerNo}`,
      );
      return {
        row: found,
        event: found && eventOf(ask, Number(found.recorded_ms)),
      };
    });
    if (!row) return success(null);
    const isReported = row.how === "reported";
    const answer = {
      answerNo: ask.answerNo,
      option: row.option_id,
      revision: storedInteger(row.revision, "ask_answer.revision", 1),
      actor: row.actor,
      pressed: row.how === "browser",
      atMs: storedInteger(row.recorded_ms, "ask_answer.recorded_ms"),
      // The agent that reported an answer has it.
      received:
        event !== undefined &&
        (event.body.reported !== undefined || event.revision <= ask.seen),
    };
    if (!isReported) return success(answer);
    const reported = await reportFor(person, ask, row.actor, event?.body ?? {});
    return reported.ok
      ? success({ ...answer, reported: reported.value })
      : reported;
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

  async function cardOf(
    person: string,
    ask: PersonAsk,
    newer: boolean,
  ): Promise<RecoveryResult<StoredCard>> {
    const answer = ask.answerNo ? await answerOf(person, ask) : success(null);
    if (!answer.ok) return answer;
    const facts = readQuery(() => ({
      answer: answer.value,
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
      newer,
      words: text.value ? shownWords(text.value) : null,
    });
  }

  async function cardsOf(person: string, asks: readonly PersonAsk[]) {
    const cards: StoredCard[] = [];
    const newer = readQuery(() =>
      leftOutOf(
        read,
        asks.map(({ topicId, topicRevision }) => [topicId, topicRevision]),
      ),
    );
    for (const card of await Promise.all(
      asks.map((ask) =>
        cardOf(person, ask, newer.get(ask.topicId) === "no-answers"),
      ),
    )) {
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
      const waiting = await cardsOf(person, found.waiting);
      if (!waiting.ok) return waiting;
      const settled = await cardsOf(person, found.settled);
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

    /** Of what an agent reported as this person's answer, what still stands. */
    reportsToTell: (person: string, sinceMs: number) =>
      readQuery(() =>
        isErased(person) ? [] : newlyReported(read, person, sinceMs),
      ),

    /** Whether the person belongs to a topic, in whatever role. */
    belongsToTopic: (person: string): boolean =>
      readQuery(() => !isErased(person) && inAnyTopic(read, person)),

    /** What the person did, in the order in which they did it. Without `after`
     * it is what the leading session has not received, and nothing that this
     * session reported itself. An `after` beyond what it received is the next
     * page of that, and any other one reads everything from there again. A
     * caller that knows no tasks hears of them in words. */
    readTopicAnswers: (
      reader: TopicReader,
      topicId: string,
      after?: number,
      knowsTasks = false,
    ) =>
      ofTopic<"answers">(reader, topicId, async (topic) => {
        const from = after ?? topic.seen;
        const rows = readQuery(() =>
          read.all<{ revision: bigint; occurred_ms: bigint; body: string }>(
            sql`SELECT revision,occurred_ms,body FROM event_record
            WHERE p='work' AND family='topic-event' AND ${
              after === undefined || after > topic.seen
                ? newsFor({ ...topic, seen: from })
                : sql`entity=${topicId} AND revision>${from} AND ${DONE}`
            }
            ORDER BY revision LIMIT ${MAX_ANSWERS_READ + 1}`,
          ),
        );
        const entries: Entry[] = [];
        let through = from;
        for (const row of rows.slice(0, MAX_ANSWERS_READ)) {
          const body = eventBody(row.body) as unknown as AnswerEvent;
          through = storedInteger(row.revision, "event_record.revision", 1);
          const entry = await entryOf(topicId, body, {
            revision: through,
            atMs: storedInteger(row.occurred_ms, "event_record.occurred_ms"),
            number: body.number,
          });
          if (!entry.ok) return entry;
          entries.push(entry.value);
        }
        const more = rows.length > MAX_ANSWERS_READ;
        return success({
          view: "answers",
          topicId,
          entries: knowsTasks ? entries : entries.map(withoutTasks),
          through,
          more,
        });
      }),
  };

  /** One thing that the person did, with their words or their choice. */
  async function entryOf(
    topicId: string,
    body: AnswerEvent,
    at: Pick<Entry, "revision" | "atMs" | "number">,
  ): Promise<RecoveryResult<Entry>> {
    const { what, answerNo, changes, text: objectId, digest } = body;
    if (what === "answered") {
      const option = await optionOf(topicId, body);
      return option.ok
        ? success({ what, ...at, answerNo, changes, ...option.value })
        : option;
    }
    if (what === "task-done") return success({ what, ...at, doneNo: answerNo });
    if (what !== "own-words" && what !== "task-words")
      return success({ what: "explain", ...at });
    const text = await readText<JournalText>({ objectId, revision: 1, digest });
    return text.ok
      ? success({ what, ...at, text: text.value?.text ?? null })
      : text;
  }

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
  /** How the agent that reported this answer heard of it. */
  readonly reported?: "message" | "dialog";
  /** The person's message in a reported answer. It is no `text`, so that no
   * reader of the history shows it. */
  readonly quote?: string;
}
