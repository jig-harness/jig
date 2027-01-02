// Scope: what the leading session reports of its person's answers in the chat.
// The answers of one message are one decision and one entry of the log. Whatever
// keeps one answer from counting is asked inside the decision, and the others
// count without it. The message is an erasable text beside the log.
import type {
  ReportedAnswers,
  ReportLeft,
  TopicReceipt,
} from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import { first, type Queries, readQuery, refuse } from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { decidingRevision } from "./source-events.ts";
import { aboutPartitions, type PersonAsk, personAsk } from "./topic-asks.ts";
import { stopsAnswers } from "./topic-newer.ts";
import { reachedTopic } from "./topic-rows.ts";
import {
  entryTextObject,
  type QuestionText,
  type Random,
  type ReadText,
  textEvidence,
} from "./topic-texts.ts";
import {
  advance,
  type LedWrite,
  topicWriter,
  type TopicAuthor,
  writesLeft,
} from "./topic-writes.ts";

/** An agent that reports, with the repositories in which its token decides. */
export interface ReportingAuthor extends TopicAuthor {
  readonly decidesIn: (partitions: readonly string[]) => boolean;
}
type Answer = ReportedAnswers["answers"][number];
type Left = NonNullable<TopicReceipt["left"]>[number];
type TopicReported = Required<Omit<TopicReceipt, "leadKey">>;
/** A question with the words that were read before the decision. */
interface Worded {
  readonly digest: string;
  readonly text: QuestionText | undefined;
}

const askIdOf = (db: Queries, topicId: string, number: number) =>
  first<{ ask_id: string }>(
    db,
    sql`SELECT ask_id FROM ask WHERE p='work' AND topic_id=${topicId}
      AND kind='decision' AND number=${number}`,
  )?.ask_id;

const askNamed = (
  db: Queries,
  person: string,
  topicId: string,
  number: number,
): PersonAsk | undefined => {
  const askId = askIdOf(db, topicId, number);
  return askId === undefined ? undefined : personAsk(db, person, askId);
};

export function topicReportOperations(
  mutate: RecoveryMutation,
  now: () => number,
  random: Random,
  read: Queries,
  readText: ReadText,
) {
  const writtenTo = topicWriter(mutate, now);

  /** The words of the questions, for a caller who reaches the topic. The write
   * compares the digest of each, and says why nobody else gets them. */
  async function wordsOf(
    { person, reaches }: ReportingAuthor,
    topicId: string,
    answers: readonly Answer[],
  ) {
    const asks = readQuery(() =>
      reachedTopic(read, person, topicId, reaches)
        ? answers.map(({ number }) => askNamed(read, person, topicId, number))
        : [],
    );
    const words = new Map<string, Worded>();
    for (const ask of asks) {
      if (!ask) continue;
      const { askId, textObject: objectId, digest } = ask;
      const text = await readText<QuestionText>({
        objectId,
        revision: 1,
        digest,
      });
      if (!text.ok) return text;
      words.set(askId, { digest, text: text.value });
    }
    return success(words);
  }

  /** What keeps this answer from counting, while the others may. */
  function leftOut(
    tx: Queries,
    author: ReportingAuthor,
    ask: PersonAsk,
    { version }: Answer,
    words: Worded | undefined,
  ): ReportLeft | undefined {
    if (ask.policy !== "ordinary") return "protected";
    // The person's own answer always counts more, and so does one that they
    // may have read as reported. They change it themselves.
    if (ask.state === "answered") return "answered";
    if (ask.state !== "open") return "closed";
    if (ask.revision !== version || ask.digest !== words?.digest)
      return "changed";
    if (ask.waits) return "waits";
    // They may have been erased since they were read.
    if (!words.text || purgedThrough(tx, ask.textObject) > 0) return "erased";
    return author.decidesIn(aboutPartitions(tx, ask.askId))
      ? undefined
      : "repository";
  }

  return {
    /** Record what the token's own person answered in the chat. A refusal names
     * in `left` what kept each answer out. */
    async reportTopicAnswers(
      author: ReportingAuthor,
      at: LedWrite,
      report: ReportedAnswers,
    ) {
      const { answers } = report;
      const quoted = "quote" in report ? report.quote : undefined;
      // Two options for one question say nothing of which one was meant.
      if (new Set(answers.map(({ number }) => number)).size < answers.length)
        return refuse("proposal-mismatch");
      const words = await wordsOf(author, at.topicId, answers);
      if (!words.ok) return refuse("recovery-paused");
      let left: Left[] = [];
      const written = await writtenTo<TopicReported>(
        author,
        at,
        at,
        (tx, topic, nowMs, keep) => {
          left = [];
          const { topicId, term } = topic;
          const { person } = author;
          // The one who leads is the one whose answers these are.
          const session = first<{ session_id: string }>(
            tx,
            sql`SELECT session_id FROM topic_lead
              WHERE p='work' AND topic_id=${topicId} AND ended_ms IS NULL
                AND principal=${person}`,
          )?.session_id;
          if (session === undefined) return refuse("lease-lost");
          if (stopsAnswers(tx, topicId)) return refuse("newer-entry");
          const counted: { ask: PersonAsk; option: string }[] = [];
          for (const answer of answers) {
            const { number, option } = answer;
            const ask = askNamed(tx, person, topicId, number);
            if (!ask) return refuse("proposal-mismatch");
            const text = words.value.get(ask.askId);
            const why = leftOut(tx, author, ask, answer, text);
            if (why) {
              left.push({ number, why });
              continue;
            }
            const key = Object.entries(text?.text?.optionKeys ?? {}).find(
              ([, id]) => id === option,
            )?.[0];
            if (key === undefined) return refuse("proposal-mismatch");
            counted.push({ ask, option: key });
          }
          if (!counted.length) return refuse("attempt-closed");
          if (writesLeft(tx, topicId, nowMs) < counted.length)
            return refuse("rate-limited");
          const message =
            quoted === undefined
              ? undefined
              : keep(
                  textEvidence(
                    entryTextObject(decidingRevision(tx, "work"), 1, random),
                    1,
                    { text: quoted },
                    random,
                  ),
                );
          let { revision } = topic;
          const reported = counted.map(({ ask, option }) => {
            const { askId, number, digest } = ask;
            const answerNo = ask.answerNo + 1;
            tx.run(sql`INSERT INTO ask_answer (p,ask_id,answer_no,revision,content_digest,option_id,actor,
                reporter,how,text_digest,recorded_ms,outcome,checked_ms)
              VALUES ('work',${askId},${answerNo},${ask.revision},${digest},${option},${person},
                ${session},'reported',${message?.digest ?? null},${nowMs},NULL,NULL)`);
            tx.run(sql`UPDATE ask SET state='answered',answer_no=${answerNo},closed_ms=${nowMs}
              WHERE p='work' AND ask_id=${askId}`);
            revision = advance(tx, { topicId, revision }, nowMs, "answered", {
              term,
              number,
              answerNo,
              changes: null,
              option,
              reported: message ? "message" : "dialog",
              ...(message
                ? { quote: message.objectId, digest: message.digest }
                : {}),
            });
            return { number, answerNo };
          });
          return { topicId, revision, term, reported, left };
        },
      );
      return written.ok ? written : { ...written, left };
    },
  };
}
