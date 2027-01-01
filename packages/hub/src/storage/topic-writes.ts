// Scope: what an agent writes to a topic: it creates one, takes its lead,
// writes the brief, adds to the journal and asks questions. Each is one decision
// and one entry of the log. A refusal decides nothing, so it reaches no log.
import {
  type AskedQuestion,
  MAX_OPEN_QUESTIONS,
  MAX_QUESTIONS_PER_HOUR,
  MAX_TOPIC_WRITES_PER_HOUR,
  MAX_TOPICS_PER_HOUR,
  type TopicBrief,
  type TopicEventKind,
} from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { RecoveryEvidence } from "../recovery-log/port.ts";
import { orderTopicOptions } from "../topics/questions.ts";
import {
  changed,
  first,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { checkReplay, saveReplay } from "./replay.ts";
import { appendEvent, decidingRevision } from "./source-events.ts";
import { seenByNext } from "./topic-answer-reads.ts";
import {
  generateTopicSessionId,
  topicPersonId,
  topicPersonObject,
} from "./topic-person-schema.ts";
import {
  reachedTopic,
  type TokenReaches,
  type TopicRow,
} from "./topic-rows.ts";
import {
  entryTextObject,
  headTextObject,
  type Random,
  randomHex,
  textEvidence,
} from "./topic-texts.ts";

const HOUR_MS = 3_600_000;

/** Who sent a write. The Hub keeps marks of the key and of the request, which
 * only its own secret can make, and never what was sent. */
export interface TopicSender {
  readonly person: string;
  readonly operation:
    | "topic.write"
    | "decision.ask"
    | "task.write"
    | "task.done"
    | "task.tell"
    | "decision.answer"
    | "decision.tell"
    | "topic.archive";
  readonly keyMark: string;
  readonly requestMark: string;
}
/** An agent that writes, with the topics that its token uses. */
export interface TopicAuthor extends TopicSender {
  readonly reaches: TokenReaches;
}
/** Whoever holds the lead writes, with the revision that they read. */
export interface LedWrite {
  readonly topicId: string;
  readonly revision: number;
  readonly term: number;
  readonly leadKey: string;
}
/** The key of a term. The same request makes the same one again. */
export type LeadKeyOf = (topicId: string, term: number) => string;

export interface NewTopic {
  readonly topicId: string;
  readonly title: string;
  readonly brief: TopicBrief;
  /** The numbers that the first question and the first task get. */
  readonly firstDecision: number;
  readonly firstTask: number;
  /** What the first event says of the token that made the topic. */
  readonly createdBy: string;
  /** Whether the token may still create a topic. */
  readonly mayCreate: () => boolean;
}
export interface NewQuestion {
  readonly question: AskedQuestion;
  readonly policy: "ordinary" | "protected";
}

export interface TopicWritten {
  readonly topicId: string;
  readonly revision: number;
  readonly term: number;
}
export interface QuestionsAsked extends TopicWritten {
  readonly batchId: string;
  readonly asked: readonly {
    readonly askId: string;
    readonly number: number;
    readonly policy: "ordinary" | "protected";
  }[];
}

const keyDigest = (key: string) => digestBytes(new TextEncoder().encode(key));

/** Whether this is the key of the topic's present lead. */
export const holdsLead = (
  topic: Pick<TopicRow, "term" | "keyDigest">,
  { term, leadKey }: Pick<LedWrite, "term" | "leadKey">,
): boolean => term === topic.term && topic.keyDigest === keyDigest(leadKey);

export const countOf = (db: Queries, query: ReturnType<typeof sql>) =>
  storedInteger(first<{ n: bigint }>(db, query)?.n ?? 0, "count");

/** The rows of a new event, and the revision that the topic has with it. */
export function advance(
  tx: Queries,
  topic: Pick<TopicRow, "topicId" | "revision">,
  nowMs: number,
  what: TopicEventKind,
  body: Readonly<Record<string, unknown>>,
): number {
  const { topicId } = topic;
  const revision = topic.revision + 1;
  appendEvent(tx, {
    partition: "work",
    family: "topic-event",
    entity: topicId,
    binding: topicId,
    occurredAtMs: nowMs,
    body: { what, ...body },
  });
  tx.run(
    sql`UPDATE topic SET seq=${revision},changed_ms=${nowMs}
      WHERE p='work' AND topic_id=${topicId}`,
  );
  return revision;
}

function startTerm(
  tx: Queries,
  topic: { readonly topicId: string; readonly term: number },
  person: string,
  key: string,
  seen: number,
  nowMs: number,
  random: Random,
): void {
  tx.run(sql`INSERT INTO topic_lead (p,topic_id,term,principal,session_id,key_digest,seen_seq,taken_ms,ended_ms,ended_why)
    VALUES ('work',${topic.topicId},${topic.term},${person},${generateTopicSessionId(random)},
      ${keyDigest(key)},${seen},${nowMs},NULL,NULL)`);
}

function useTopics(tx: Queries, nowMs: number): void {
  if (!first(tx, sql`SELECT 1 AS one FROM topics_used WHERE singleton=1`))
    tx.run(sql`INSERT INTO topics_used VALUES (1,${nowMs})`);
}

/** Writes of a topic with their receipts. */
export function topicReceipts(mutate: RecoveryMutation, now: () => number) {
  const clock = () => safeInteger(now(), "Hub clock");

  /** One write with its receipt, which the same request gets again. `decide`
   * runs once the request is new, and what it makes is kept with the texts. */
  return function written<Receipt extends object>(
    author: TopicSender,
    refusal: (tx: Queries) => ReturnType<typeof refuse> | undefined,
    reachesReceipt: (tx: Queries, receipt: Receipt) => boolean,
    decide: (
      tx: Queries,
      nowMs: number,
      keep: (evidence: RecoveryEvidence) => RecoveryEvidence,
    ) => { ok: true; receipt: Receipt } | ReturnType<typeof refuse>,
  ) {
    const person = topicPersonId(author.person);
    let texts: RecoveryEvidence[] = [];
    return mutate(
      "work",
      [],
      (tx, opId) => {
        texts = [];
        const nowMs = clock();
        if (purgedThrough(tx, topicPersonObject(person)) > 0)
          return refuse("not-found");
        const refused = refusal(tx);
        if (refused) return refused;
        const identity = {
          caller: person,
          operation: author.operation,
          key: author.keyMark,
          messageId: null,
          payloadDigest: author.requestMark,
          receivedAtMs: nowMs,
        };
        const replay = checkReplay(tx, identity, "work");
        if (replay.kind === "conflict") return refuse("key-reused");
        if (replay.kind === "prior") {
          const receipt = replay.outcome as Receipt;
          return reachesReceipt(tx, receipt)
            ? { ...unchanged, receipt }
            : refuse("not-found");
        }
        const outcome = decide(tx, nowMs, (evidence) => {
          texts.push(evidence);
          return evidence;
        });
        if (!outcome.ok) return outcome;
        useTopics(tx, nowMs);
        saveReplay(tx, identity, "work", opId, outcome.receipt);
        return { ...changed, receipt: outcome.receipt };
      },
      { evidenceList: () => (texts.length ? texts : undefined) },
    );
  };
}

/** What a person did on their page. It has limits of its own, so it never uses
 * up what agents may write. An answer that an agent reports is a write of the
 * agent. */
const BY_PERSON = sql`(COALESCE(json_extract(body,'$.what'),'') IN ('answered','own-words','explain','task-done','task-words','archived','taken-back')
  AND json_extract(body,'$.reported') IS NULL)`;

/** How many events agents may still write to the topic in this hour. */
export const writesLeft = (tx: Queries, topicId: string, nowMs: number) =>
  MAX_TOPIC_WRITES_PER_HOUR -
  countOf(
    tx,
    sql`SELECT count(*) AS n FROM event_record WHERE p='work' AND family='topic-event'
      AND binding=${topicId} AND occurred_ms>${nowMs - HOUR_MS} AND NOT ${BY_PERSON}`,
  );

/** Writes of an agent to a topic that exists. */
export function topicWriter(mutate: RecoveryMutation, now: () => number) {
  const written = topicReceipts(mutate, now);

  return function writtenTo<Receipt extends TopicWritten>(
    author: TopicAuthor,
    at: { readonly topicId: string; readonly revision: number },
    lead: Pick<LedWrite, "term" | "leadKey"> | undefined,
    decide: (
      tx: Queries,
      topic: TopicRow,
      nowMs: number,
      keep: (evidence: RecoveryEvidence) => RecoveryEvidence,
    ) => Receipt | ReturnType<typeof refuse>,
  ) {
    const reached = (tx: Queries) =>
      reachedTopic(tx, author.person, at.topicId, author.reaches);
    return written<Receipt>(
      author,
      (tx) => (reached(tx) ? undefined : refuse("not-found")),
      () => true,
      (tx, nowMs, keep) => {
        const topic = reached(tx);
        if (!topic) return refuse("not-found");
        if (lead && !holdsLead(topic, lead)) return refuse("lease-lost");
        if (topic.revision !== at.revision) return refuse("stale-revision");
        if (writesLeft(tx, topic.topicId, nowMs) < 1)
          return refuse("rate-limited");
        const receipt = decide(tx, topic, nowMs, keep);
        return "topicId" in receipt ? { ok: true, receipt } : receipt;
      },
    );
  };
}

export function topicWriteOperations(
  mutate: RecoveryMutation,
  now: () => number,
  random: Random,
) {
  const written = topicReceipts(mutate, now);
  const writtenTo = topicWriter(mutate, now);

  /** The rows of one question. The Hub names each option itself, because the
   * agent's own name for one could be a word. */
  function insertQuestion(
    tx: Queries,
    { question, policy }: NewQuestion,
    ask: {
      readonly topicId: string;
      readonly term: number;
      readonly number: number;
      readonly batchId: string;
      readonly person: string;
      readonly objectId: string;
      readonly nowMs: number;
    },
  ) {
    const { stopped, dueAtMs = null, device, ...words } = question;
    const { options, recommended } = words.wording.call;
    const ordered = orderTopicOptions(
      options,
      recommended,
      words.combinedOptions,
    );
    const optionKeys = Object.fromEntries(
      ordered.map(({ id }, index) => [`o${index + 1}`, id]),
    );
    const recommendedKey = `o${ordered.findIndex(({ id }) => id === recommended) + 1}`;
    const askId = `ask_${randomHex(random)}`;
    const text = textEvidence(
      ask.objectId,
      1,
      { question: words, optionKeys },
      random,
    );
    const { topicId, number, batchId, person, term, nowMs } = ask;
    tx.run(sql`INSERT INTO ask (p,ask_id,topic_id,kind,number,revision,content_digest,state,policy,recommended,
        batch_id,device,assignee,stopped,term,answer_no,asked_ms,due_ms,expires_ms,closed_ms)
      VALUES ('work',${askId},${topicId},'decision',${number},1,${text.digest},'open',${policy},${recommendedKey},
        ${batchId},${device ?? "unstated"},${person},${stopped ? 1 : 0},${term},0,${nowMs},${dueAtMs},NULL,NULL)`);
    tx.run(sql`INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
      VALUES ('work',${askId},1,${text.digest},${ask.objectId},${nowMs})`);
    return { text, asked: { askId, number, policy } };
  }

  return {
    /** Create a topic of this person, whose first lead is the caller. */
    createTopic(author: TopicAuthor, topic: NewTopic, leadKeyOf: LeadKeyOf) {
      const { topicId, createdBy } = topic;
      return written<TopicWritten>(
        author,
        () => (topic.mayCreate() ? undefined : refuse("outside-scope")),
        (tx, receipt) =>
          !!reachedTopic(tx, author.person, receipt.topicId, author.reaches),
        (tx, nowMs, keep) => {
          const recent = countOf(
            tx,
            sql`SELECT count(*) AS n FROM topic_member m
              JOIN event_record e ON e.p=m.p AND e.family='topic-event'
                AND e.entity=m.topic_id AND e.revision=1
              WHERE m.p='work' AND m.principal=${author.person} AND m.role='owner'
                AND e.occurred_ms>${nowMs - HOUR_MS}`,
          );
          if (recent >= MAX_TOPICS_PER_HOUR) return refuse("rate-limited");
          const { title, brief, firstDecision, firstTask } = topic;
          const text = keep(
            textEvidence(headTextObject(topicId), 1, { title, brief }, random),
          );
          tx.run(sql`INSERT INTO topic (p,topic_id,state,chat,audience_rev,seq,last_decision,last_task,text_rev,text_digest,changed_ms,ends_ms)
            VALUES ('work',${topicId},'active','off',1,1,${firstDecision - 1},${firstTask - 1},1,${text.digest},${nowMs},NULL)`);
          tx.run(
            sql`INSERT INTO topic_member (p,principal,topic_id,role) VALUES ('work',${author.person},${topicId},'owner')`,
          );
          const lead = { topicId, term: 1 };
          startTerm(
            tx,
            lead,
            author.person,
            leadKeyOf(topicId, 1),
            1,
            nowMs,
            random,
          );
          advance(tx, { topicId, revision: 0 }, nowMs, "created", {
            term: 1,
            by: createdBy,
            textRevision: 1,
            digest: text.digest,
          });
          return { ok: true, receipt: { ...lead, revision: 1 } };
        },
      );
    },

    /** Take the lead. The session that had it can write nothing any more. */
    takeTopicLead(
      author: TopicAuthor,
      at: Pick<LedWrite, "topicId" | "revision">,
      leadKeyOf: LeadKeyOf,
    ) {
      return writtenTo<TopicWritten>(
        author,
        at,
        undefined,
        (tx, topic, nowMs) => {
          const { topicId } = topic;
          const term = topic.term + 1;
          // What the session before had not read is still unread, and what it
          // reported is news to this one.
          const seen = seenByNext(tx, topic);
          tx.run(sql`UPDATE topic_lead SET ended_ms=${nowMs},ended_why='taken-over'
            WHERE p='work' AND topic_id=${topicId} AND ended_ms IS NULL`);
          startTerm(
            tx,
            { topicId, term },
            author.person,
            leadKeyOf(topicId, term),
            seen,
            nowMs,
            random,
          );
          const revision = advance(tx, topic, nowMs, "lead-taken", { term });
          return { topicId, revision, term };
        },
      );
    },

    /** Replace the brief. `title` is the one read at this revision. */
    writeTopicBrief(
      author: TopicAuthor,
      at: LedWrite,
      title: string | null,
      brief: TopicBrief,
    ) {
      return writtenTo<TopicWritten>(
        author,
        at,
        at,
        (tx, topic, nowMs, keep) => {
          const { topicId, term } = topic;
          const objectId = headTextObject(topicId);
          const textRevision = topic.textRevision + 1;
          // A title that was erased since it was read does not come back.
          const erased = purgedThrough(tx, objectId) >= topic.textRevision;
          const text = keep(
            textEvidence(
              objectId,
              textRevision,
              { title: erased ? null : title, brief },
              random,
            ),
          );
          tx.run(sql`UPDATE topic SET text_rev=${textRevision},text_digest=${text.digest}
            WHERE p='work' AND topic_id=${topicId}`);
          const revision = advance(tx, topic, nowMs, "brief-written", {
            term,
            textRevision,
            digest: text.digest,
          });
          return { topicId, revision, term };
        },
      );
    },

    writeTopicJournal(author: TopicAuthor, at: LedWrite, text: string) {
      return writtenTo<TopicWritten>(
        author,
        at,
        at,
        (tx, topic, nowMs, keep) => {
          const { topicId, term } = topic;
          const seq = decidingRevision(tx, "work");
          const { objectId, digest } = keep(
            textEvidence(entryTextObject(seq, 1, random), 1, { text }, random),
          );
          const body = { term, text: objectId, digest };
          const revision = advance(tx, topic, nowMs, "journal", body);
          return { topicId, revision, term };
        },
      );
    },

    /** The leading session received the answers up to `through`. This adds no
     * event, so that hearing of an answer is no news of the topic. */
    async hearTopicAnswers(
      author: Pick<TopicAuthor, "person" | "reaches">,
      at: Pick<LedWrite, "topicId" | "term" | "leadKey"> & {
        readonly through: number;
      },
    ) {
      const { topicId, term } = at;
      let revision = 0;
      const heard = await mutate("work", [], (tx) => {
        const topic = reachedTopic(tx, author.person, topicId, author.reaches);
        if (!topic) return refuse("not-found");
        if (!holdsLead(topic, at)) return refuse("lease-lost");
        if (at.through > topic.revision) return refuse("stale-revision");
        ({ revision } = topic);
        if (at.through <= topic.seen) return unchanged;
        tx.run(sql`UPDATE topic_lead SET seen_seq=${at.through}
          WHERE p='work' AND topic_id=${topicId} AND term=${term}`);
        return changed;
      });
      return heard.ok
        ? ({ ...heard, receipt: { topicId, revision, term } } as const)
        : heard;
    },

    /** Ask the owner all of these, or none of them. */
    askTopicQuestions(
      author: TopicAuthor,
      at: LedWrite,
      questions: readonly NewQuestion[],
    ) {
      return writtenTo<QuestionsAsked>(
        author,
        at,
        at,
        (tx, topic, nowMs, keep) => {
          const { topicId, term } = topic;
          const recent = countOf(
            tx,
            sql`SELECT count(*) AS n FROM ask WHERE p='work' AND topic_id=${topicId}
              AND kind='decision' AND asked_ms>${nowMs - HOUR_MS}`,
          );
          const open = countOf(
            tx,
            sql`SELECT count(*) AS n FROM ask WHERE p='work' AND topic_id=${topicId}
              AND kind='decision' AND closed_ms IS NULL`,
          );
          if (
            recent + questions.length > MAX_QUESTIONS_PER_HOUR ||
            open + questions.length > MAX_OPEN_QUESTIONS
          )
            return refuse("rate-limited");
          const seq = decidingRevision(tx, "work");
          const batchId = `batch_${randomHex(random)}`;
          const asked = questions.map((question, index) => {
            const row = insertQuestion(tx, question, {
              topicId,
              term,
              batchId,
              nowMs,
              person: author.person,
              number: topic.lastDecision + index + 1,
              objectId: entryTextObject(seq, index + 1, random),
            });
            keep(row.text);
            return row.asked;
          });
          tx.run(sql`UPDATE topic SET last_decision=${topic.lastDecision + asked.length}
            WHERE p='work' AND topic_id=${topicId}`);
          const revision = advance(tx, topic, nowMs, "asked", {
            term,
            batchId,
            numbers: asked.map(({ number }) => number),
          });
          return { topicId, revision, term, batchId, asked };
        },
      );
    },
  };
}
