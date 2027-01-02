// Scope: what a person writes to a question of an agent: an answer, a changed
// answer, their own words, and that they want it explained. Each is one
// decision and one entry of the log. A refusal decides nothing, so it reaches no
// log. The log names the person only by their random number, and holds no word.
import {
  MAX_PERSON_WRITES_PER_HOUR,
  type AnswerReceipt,
  type DecisionAnswer,
  type DecisionTell,
  type TellReceipt,
} from "@jig/protocol/decision-calls";
import { sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryEvidence } from "../recovery-log/port.ts";
import { type Queries, readQuery, refuse } from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { decidingRevision } from "./source-events.ts";
import { stopsAnswers } from "./topic-newer.ts";
import { aboutPartitions, type PersonAsk, personAsk } from "./topic-asks.ts";
import {
  entryTextObject,
  type QuestionText,
  type Random,
  randomHex,
  type ReadText,
  textEvidence,
} from "./topic-texts.ts";
import {
  advance,
  countOf,
  topicReceipts,
  type TopicSender,
} from "./topic-writes.ts";

const HOUR_MS = 3_600_000;
const EXPLAIN = "Please explain this question in more detail.";

/** A person on their own page. */
export interface AnsweringPerson extends TopicSender {
  /** Whether their session stands now, asked inside the decision. */
  readonly stands: () => boolean;
  /** Whether they may decide now in every one of these partitions. */
  readonly decidesIn: (partitions: readonly string[]) => boolean;
}

/** The exact question that the page showed. */
type Seen = Pick<DecisionAnswer, "askId" | "revision" | "digest">;

/** How often a person answered since then, and how often they wrote to agents. */
export const personWrites = (person: string, since: number) => [
  sql`SELECT count(*) AS n FROM ask_answer
    WHERE p='work' AND recorded_ms>${since} AND actor=${person} AND how<>'reported'`,
  // SQLite keeps the order of a CROSS JOIN: first the topics of this person,
  // since a message has an index by its topic. Turned round, each write would
  // read every message on the Hub.
  sql`SELECT count(*) AS n FROM topic_member m CROSS JOIN entry_comment c
    WHERE m.p='work' AND m.principal=${person} AND c.p='work' AND c.topic_id=m.topic_id
      AND c.author=${person} AND c.created_ms>${since}`,
];

/** Every write stays in the log for ever, so there is an end to these, over all
 * topics together. What agents report counts among their own writes, so they
 * never use it up. */
export function tooMany(tx: Queries, person: string, nowMs: number): boolean {
  const [answers = 0, told = 0] = personWrites(person, nowMs - HOUR_MS).map(
    (query) => countOf(tx, query),
  );
  return answers + told >= MAX_PERSON_WRITES_PER_HOUR;
}

/** What a person says to the leading session about an entry, and the event of
 * it. The words are kept as evidence beside the log. */
export function sayToLead(
  tx: Queries,
  {
    ask,
    person,
    what,
    text,
    nowMs,
  }: {
    readonly ask: PersonAsk;
    readonly person: string;
    readonly what: "own-words" | "explain" | "task-words";
    readonly text: string;
    readonly nowMs: number;
  },
  keep: (evidence: RecoveryEvidence) => RecoveryEvidence,
  random: Random,
): string {
  const { topicId, term, number, askId } = ask;
  const { objectId, digest } = keep(
    textEvidence(
      entryTextObject(decidingRevision(tx, "work"), 1, random),
      1,
      { text },
      random,
    ),
  );
  const tellId = `tell_${randomHex(random)}`;
  tx.run(sql`INSERT INTO entry_comment (p,comment_id,topic_id,entry_id,entry_version,author,
      session_id,to_agent,text_rev,text_digest,created_ms,removed_ms)
    VALUES ('work',${tellId},${topicId},${askId},${ask.revision},${person},
      NULL,1,1,${digest},${nowMs},NULL)`);
  advance(tx, { topicId, revision: ask.topicRevision }, nowMs, what, {
    term,
    number,
    tellId,
    text: objectId,
    digest,
  });
  return tellId;
}

export function topicAnswerOperations(
  mutate: RecoveryMutation,
  now: () => number,
  random: Random,
  read: Queries,
  readText: ReadText,
) {
  const written = topicReceipts(mutate, now);

  /** The words of the question that the page showed, if this person reaches it.
   * Nothing is read for anybody else, and the write says why. */
  async function wordsOf(person: string, seen: Seen) {
    const ask = readQuery(() => personAsk(read, person, seen.askId));
    return ask?.digest === seen.digest
      ? await readText<QuestionText>({
          objectId: ask.textObject,
          revision: 1,
          digest: ask.digest,
        })
      : success(undefined);
  }

  /** What keeps this person from the question at all. It comes before the
   * receipt of an earlier press, so nobody gets one who lost the right. */
  function closed(tx: Queries, by: AnsweringPerson, askId: string) {
    if (!by.stands()) return refuse("grant-unavailable");
    if (!personAsk(tx, by.person, askId)) return refuse("not-found");
    return by.decidesIn(aboutPartitions(tx, askId))
      ? undefined
      : refuse("outside-scope");
  }

  /** The question, if what the page showed is what stands there now. */
  function standing(
    tx: Queries,
    by: AnsweringPerson,
    seen: Seen,
  ):
    | { readonly ok: true; readonly ask: PersonAsk }
    | ReturnType<typeof refuse> {
    const ask = personAsk(tx, by.person, seen.askId);
    if (!ask) return refuse("not-found");
    if (ask.state !== "open" && ask.state !== "answered")
      return refuse("attempt-closed");
    return ask.revision === seen.revision && ask.digest === seen.digest
      ? { ok: true, ask }
      : refuse("stale-revision");
  }

  return {
    /** Answer a question, or change its answer. The first answer counts until
     * somebody who read it changes it. */
    async answerTopicQuestion(by: AnsweringPerson, asked: DecisionAnswer) {
      const { askId, option, answerSeen } = asked;
      // The options are read before the write. The digest that the write
      // compares is the one of this very text.
      const text = await wordsOf(by.person, asked);
      if (!text.ok) return refuse("recovery-paused");
      return written<AnswerReceipt>(
        by,
        (tx) => closed(tx, by, askId),
        () => true,
        (tx, nowMs) => {
          const now = standing(tx, by, asked);
          if (!now.ok) return now;
          const { ask } = now;
          if (ask.policy !== "ordinary") return refuse("effect-forbidden");
          if (ask.answerNo !== answerSeen) return refuse("already-consumed");
          if (stopsAnswers(tx, ask.topicId)) return refuse("newer-entry");
          if (ask.waits) return refuse("exclusive-target-conflict");
          // They may have been erased since they were read.
          if (!text.value || purgedThrough(tx, ask.textObject) > 0)
            return refuse("evidence-purged");
          if (!Object.hasOwn(text.value.optionKeys, option))
            return refuse("proposal-mismatch");
          if (tooMany(tx, by.person, nowMs)) return refuse("rate-limited");
          const answerNo = answerSeen + 1;
          const changes = answerSeen || null;
          tx.run(sql`INSERT INTO ask_answer (p,ask_id,answer_no,revision,content_digest,option_id,actor,
              reporter,how,text_digest,recorded_ms,outcome,checked_ms)
            VALUES ('work',${askId},${answerNo},${ask.revision},${ask.digest},${option},${by.person},
              NULL,'browser',NULL,${nowMs},NULL,NULL)`);
          tx.run(sql`UPDATE ask SET state='answered',answer_no=${answerNo},
              closed_ms=COALESCE(closed_ms,${nowMs})
            WHERE p='work' AND ask_id=${askId}`);
          const { topicId, term, number } = ask;
          advance(
            tx,
            { topicId, revision: ask.topicRevision },
            nowMs,
            "answered",
            { term, number, answerNo, changes, option },
          );
          return {
            ok: true,
            receipt: { askId, answerNo, changes, recordedAtMs: nowMs },
          };
        },
      );
    },

    /** Say something to the leading session. It closes and frees nothing, so an
     * answered question and one that waits for another take it too. */
    async tellTopicLead(by: AnsweringPerson, asked: DecisionTell) {
      const { askId } = asked;
      const text = await wordsOf(by.person, asked);
      if (!text.ok) return refuse("recovery-paused");
      return written<TellReceipt>(
        by,
        (tx) => closed(tx, by, askId),
        () => true,
        (tx, nowMs, keep) => {
          const now = standing(tx, by, asked);
          if (!now.ok) return now;
          const { ask } = now;
          // Words on a protected question could pass for the answer that
          // nobody gives here. A request to explain it carries none.
          if (asked.act === "words" && ask.policy !== "ordinary")
            return refuse("effect-forbidden");
          // Whoever writes about an answer has seen it.
          if (ask.answerNo !== asked.answerSeen)
            return refuse("already-consumed");
          // Nobody can say what words are about once the question was erased.
          if (!text.value || purgedThrough(tx, ask.textObject) > 0)
            return refuse("evidence-purged");
          if (tooMany(tx, by.person, nowMs)) return refuse("rate-limited");
          const said =
            asked.act === "words"
              ? ({ what: "own-words", text: asked.text } as const)
              : ({ what: "explain", text: EXPLAIN } as const);
          const tellId = sayToLead(
            tx,
            { ask, person: by.person, nowMs, ...said },
            keep,
            random,
          );
          return { ok: true, receipt: { askId, tellId, recordedAtMs: nowMs } };
        },
      );
    },
  };
}
