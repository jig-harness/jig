// Scope: what the pages of topics read: a person's topics, one topic with its
// brief, its questions and its journal, and one question as it was answered.
// Each read looks whether the topic is there for this person before it fetches
// words and again after, and gives the journal only to a role that may read it.
// Words come only from the verified evidence, and an erased text is null.
import {
  MAX_JOURNAL_LISTED,
  MAX_LISTED_QUESTION_BYTES,
  MAX_SETTLED_LISTED,
  MAX_TOPICS_LISTED,
  readsJournal,
  type SettledLine,
  type TopicPage,
  type TopicQuestionRecord,
  type TopicsListed,
  type WaitingLine,
} from "@jig/protocol/topic-page";
import { type LeftOut, MAX_OPEN_QUESTIONS } from "@jig/protocol/topic-calls";
import { type SQL, sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { eventBody } from "./source-events.ts";
import type { TokenReaches } from "./topic-rows.ts";
import {
  countArchived,
  openedTopic,
  openedTopics,
  type PageTopic,
  reachesArchived,
  stillOpened,
  type TopicPlace,
} from "./topic-page-rows.ts";
import { leftOutOf } from "./topic-newer.ts";
import { cutTo } from "./topic-session-reads.ts";
import {
  type HeadText,
  type JournalText,
  type QuestionText,
  type ReadText,
  shownWords,
} from "./topic-texts.ts";

/** Whose it was, by number. The page says "you", a name or nobody. */
type By<T> = Omit<T, "you" | "name"> & { readonly actor: string };
/** An answer, and whether the person pressed it in Jig. */
type Given<T> = By<T> & { readonly pressed: boolean };
/** With whoever led the topic when it was asked. */
type Asked<T> = T & { readonly asker: string };
type Journal = NonNullable<TopicPage["journal"]>;

export interface StoredSettled {
  readonly entries: readonly (Omit<SettledLine, "answer"> & {
    readonly answer: Given<NonNullable<SettledLine["answer"]>> | null;
  })[];
  readonly more: boolean;
}
export interface StoredJournal {
  readonly entries: readonly (Journal["entries"][number] & {
    /** Whose agent wrote it. */
    readonly actor: string;
  })[];
  readonly more: boolean;
}
export interface StoredPage {
  readonly topic: PageTopic;
  readonly title: string | null;
  readonly brief: TopicPage["brief"];
  readonly lead: By<NonNullable<TopicPage["lead"]>> | null;
  readonly reported: { readonly atMs: number; readonly actor: string } | null;
  readonly waiting: readonly Asked<WaitingLine>[];
  readonly settled: StoredSettled;
  readonly settledInAll: number;
  /** Set when an entry is left out that only a newer release knows. */
  readonly leftOut: LeftOut | undefined;
  /** Absent for whoever may not read it. */
  readonly journal?: StoredJournal;
}
interface StoredQuestion {
  readonly topic: PageTopic;
  readonly record: Asked<
    Omit<
      TopicQuestionRecord,
      "serverTimeMs" | "topicId" | "revision" | "role" | "archived" | "answer"
    >
  > & {
    readonly answer: Given<NonNullable<TopicQuestionRecord["answer"]>> | null;
  };
}
type Read<T> = Promise<RecoveryResult<T | undefined>>;

interface AskRow {
  readonly ask_id: string;
  readonly number: bigint;
  readonly state: SettledLine["state"];
  readonly policy: WaitingLine["policy"];
  readonly stopped: bigint;
  readonly asked_ms: bigint;
  readonly asker: string;
  readonly due_ms: bigint | null;
  readonly newest: bigint;
  readonly assignee: string;
  readonly waits: bigint;
  /** The wording that counts: the answered one, once there is an answer. */
  readonly wording: bigint;
  readonly content_digest: string;
  readonly text_object: string;
  readonly answer_no: bigint | null;
  readonly option_id: string | null;
  readonly actor: string | null;
  readonly how: "browser" | "chat" | "reported" | "machine";
  readonly recorded_ms: bigint;
}
/** An answer counts for as long as the question is settled by it. */
const ASKS = sql`SELECT a.ask_id,a.number,a.state,a.policy,a.stopped,a.asked_ms,a.due_ms,
    a.revision AS newest,a.assignee,r.revision AS wording,r.content_digest,r.text_object,
    (SELECT d.principal FROM topic_lead d
      WHERE d.p=a.p AND d.topic_id=a.topic_id AND d.term=a.term) AS asker,
    w.answer_no,w.option_id,w.actor,w.how,w.recorded_ms,
    CASE WHEN EXISTS (SELECT 1 FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
      WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
        AND b.state NOT IN ('answered','done','withdrawn')) THEN 1 ELSE 0 END AS waits
  FROM ask a
  LEFT JOIN ask_answer w ON w.p=a.p AND w.ask_id=a.ask_id AND w.answer_no=a.answer_no
    AND a.closed_ms IS NOT NULL
  JOIN ask_revision r ON r.p=a.p AND r.ask_id=a.ask_id
    AND r.revision=COALESCE(w.revision,a.revision)`;

const askTime = (value: bigint, column: string) =>
  storedInteger(value, `ask.${column}`);
const textOf = (row: AskRow) => ({
  objectId: row.text_object,
  // Each wording has an object of its own.
  revision: 1,
  digest: row.content_digest,
});
const answerOf = (row: AskRow) =>
  row.actor === null
    ? null
    : {
        actor: row.actor,
        pressed: row.how === "browser",
        atMs: storedInteger(row.recorded_ms, "ask_answer.recorded_ms"),
      };
const cutQuestion = (text: QuestionText | undefined) =>
  text
    ? cutTo(text.question.wording.call.question, MAX_LISTED_QUESTION_BYTES)
    : null;

/** The name that the chosen option had in the wording that was answered. */
function optionName(text: QuestionText | undefined, key: string | null) {
  const id = key === null ? undefined : text?.optionKeys[key];
  return (
    text?.question.wording.call.options.find((one) => one.id === id)?.name ??
    null
  );
}

/** What a session that leads writes, by the kind that the Hub gives each event.
 * No sender names a kind. */
const REPORTS = sql`json_extract(e.body,'$.what') IN ('created','lead-taken','brief-written','journal','asked',
  'task-added','task-revised','task-reopened','task-withdrawn')`;
/** What the leading agent noted, and nothing of lead or access. */
const NOTED = sql`json_extract(e.body,'$.what')='journal'`;

export function topicPageReads(read: Queries, readText: ReadText) {
  const eventsOf = (topicId: string, which: SQL) => sql`
    FROM event_record e WHERE e.p='work' AND e.family='topic-event' AND e.entity=${topicId} AND ${which}`;

  /** What `show` makes of the topic, if this person may open it before and
   * after. With another role by then, it is made for that one. */
  async function ofTopic<Shown>(
    person: string,
    topicId: string,
    show: (topic: PageTopic) => Read<Shown>,
  ): Read<Shown> {
    const look = () => readQuery(() => openedTopic(read, person, topicId));
    let topic = look();
    while (topic) {
      const shown = await show(topic);
      if (!shown.ok) return shown;
      const after = look();
      if (after?.role === topic.role) return shown;
      topic = after;
    }
    return success(undefined);
  }

  /** The words of each row, in the same order. */
  async function textsOf<Words>(
    references: readonly Parameters<ReadText>[0][],
  ): Promise<RecoveryResult<readonly (Words | undefined)[]>> {
    const texts: (Words | undefined)[] = [];
    for (const text of await Promise.all(
      references.map((one) => readText<Words>(one)),
    )) {
      if (!text.ok) return text;
      texts.push(text.value);
    }
    return success(texts);
  }

  async function waitingOf(
    topicId: string,
  ): Promise<RecoveryResult<StoredPage["waiting"]>> {
    const rows = readQuery(() =>
      read.all<AskRow>(sql`${ASKS}
        WHERE a.p='work' AND a.topic_id=${topicId} AND a.closed_ms IS NULL AND a.kind='decision'
        ORDER BY waits,a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.number
        LIMIT ${MAX_OPEN_QUESTIONS}`),
    );
    const texts = await textsOf<QuestionText>(rows.map(textOf));
    if (!texts.ok) return texts;
    return success(
      rows.map((row, at) => ({
        askId: row.ask_id,
        number: storedInteger(row.number, "ask.number", 1),
        question: cutQuestion(texts.value[at]),
        policy: row.policy,
        stopped: Number(row.stopped) === 1,
        dueAtMs: row.due_ms === null ? null : askTime(row.due_ms, "due_ms"),
        askedAtMs: askTime(row.asked_ms, "asked_ms"),
        asker: row.asker,
        waits: Number(row.waits) === 1,
      })),
    );
  }

  /** The settled questions, the last settled first, after question `after`. A
   * question that is open again by now stands at no place, so it is the start. */
  async function settledOf(
    topicId: string,
    after?: number,
  ): Promise<RecoveryResult<StoredSettled>> {
    const rows = readQuery(() => {
      const last =
        after === undefined
          ? undefined
          : first<{ closed_ms: bigint | null }>(
              read,
              sql`SELECT closed_ms FROM ask WHERE p='work' AND topic_id=${topicId}
                AND kind='decision' AND number=${after}`,
            )?.closed_ms;
      const below =
        last === undefined || last === null
          ? sql`a.closed_ms IS NOT NULL`
          : sql`a.closed_ms<=${last} AND (a.closed_ms<${last} OR a.number<${after})`;
      return read.all<AskRow>(sql`${ASKS}
        WHERE a.p='work' AND a.topic_id=${topicId} AND ${below} AND a.kind='decision'
        ORDER BY a.closed_ms DESC,a.number DESC LIMIT ${MAX_SETTLED_LISTED + 1}`);
    });
    const listed = rows.slice(0, MAX_SETTLED_LISTED);
    const texts = await textsOf<QuestionText>(listed.map(textOf));
    if (!texts.ok) return texts;
    const entries = listed.map((row, at) => {
      const given = answerOf(row);
      const text = texts.value[at];
      return {
        number: storedInteger(row.number, "ask.number", 1),
        question: cutQuestion(text),
        state: row.state,
        answer: given && {
          ...given,
          option: optionName(text, row.option_id),
          reported: row.how === "reported",
        },
      };
    });
    return success({ entries, more: rows.length > listed.length });
  }

  /** The journal, the newest first, before revision `after`. */
  async function journalOf(
    topicId: string,
    after?: number,
  ): Promise<RecoveryResult<StoredJournal>> {
    const before = after === undefined ? sql`` : sql`AND e.revision<${after}`;
    const rows = readQuery(() =>
      read.all<{
        revision: bigint;
        occurred_ms: bigint;
        body: string;
      }>(sql`SELECT e.revision,e.occurred_ms,e.body ${eventsOf(topicId, NOTED)} ${before}
        ORDER BY e.revision DESC LIMIT ${MAX_JOURNAL_LISTED + 1}`),
    );
    const leads = readQuery(() => principalsOf(topicId));
    const listed = rows.slice(0, MAX_JOURNAL_LISTED).map((row) => {
      const { text, digest, term } = eventBody(row.body);
      return {
        revision: storedInteger(row.revision, "event_record.revision", 1),
        atMs: storedInteger(row.occurred_ms, "event_record.occurred_ms"),
        actor: leads.get(Number(term)) ?? "",
        reference: {
          objectId: String(text),
          revision: 1,
          digest: String(digest),
        },
      };
    });
    const texts = await textsOf<JournalText>(
      listed.map(({ reference }) => reference),
    );
    if (!texts.ok) return texts;
    return success({
      entries: listed.map(({ reference: _reference, ...entry }, at) => ({
        ...entry,
        text: texts.value[at]?.text ?? null,
      })),
      more: rows.length > listed.length,
    });
  }

  /** Whose agent led in each term. */
  const principalsOf = (topicId: string): ReadonlyMap<number, string> =>
    new Map(
      read
        .all<{ term: bigint; principal: string }>(
          sql`SELECT term,principal FROM topic_lead WHERE p='work' AND topic_id=${topicId}`,
        )
        .map(({ term, principal }) => [Number(term), principal]),
    );

  /** Who leads, and when an agent last wrote. */
  function leadOf(topicId: string): Pick<StoredPage, "lead" | "reported"> {
    const lead = first<{ principal: string; taken_ms: bigint }>(
      read,
      sql`SELECT principal,taken_ms FROM topic_lead
        WHERE p='work' AND topic_id=${topicId} AND ended_ms IS NULL`,
    );
    const last = first<{ occurred_ms: bigint; body: string }>(
      read,
      sql`SELECT e.occurred_ms,e.body ${eventsOf(topicId, REPORTS)}
        ORDER BY e.revision DESC LIMIT 1`,
    );
    return {
      lead: lead
        ? {
            actor: lead.principal,
            sinceMs: storedInteger(lead.taken_ms, "topic_lead.taken_ms"),
          }
        : null,
      reported: last
        ? {
            atMs: storedInteger(last.occurred_ms, "event_record.occurred_ms"),
            actor:
              principalsOf(topicId).get(Number(eventBody(last.body).term)) ??
              "",
          }
        : null,
    };
  }

  async function pageOf(topic: PageTopic): Read<StoredPage> {
    const { topicId, role } = topic;
    const facts = readQuery(() => ({
      ...leadOf(topicId),
      leftOut: leftOutOf(read, [[topicId, topic.revision]]).get(topicId),
      settledInAll: storedInteger(
        first<{ n: bigint }>(
          read,
          sql`SELECT count(*) AS n FROM ask WHERE p='work' AND topic_id=${topicId}
            AND closed_ms IS NOT NULL AND kind='decision'`,
        )?.n ?? 0,
        "settled questions",
      ),
    }));
    const [head, waiting, settled, journal] = await Promise.all([
      readText<HeadText>(topic.head),
      waitingOf(topicId),
      settledOf(topicId),
      readsJournal(role) ? journalOf(topicId) : undefined,
    ]);
    if (!head.ok) return head;
    if (!waiting.ok) return waiting;
    if (!settled.ok) return settled;
    if (journal && !journal.ok) return journal;
    const { title = null, brief = null } = head.value ?? {};
    return success({
      topic,
      title,
      brief,
      ...facts,
      waiting: waiting.value,
      settled: settled.value,
      ...(journal ? { journal: journal.value } : {}),
    });
  }

  async function questionOf(
    person: string,
    topic: PageTopic,
    number: number,
  ): Read<StoredQuestion> {
    const { topicId, role, state } = topic;
    const row = readQuery(() =>
      first<AskRow>(
        read,
        sql`${ASKS} WHERE a.p='work' AND a.topic_id=${topicId}
          AND a.kind='decision' AND a.number=${number}`,
      ),
    );
    if (!row) return success(undefined);
    const replacedBy = readQuery(() =>
      read
        .all<{ number: bigint }>(
          sql`SELECT b.number FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
            WHERE l.p='work' AND l.peer_id=${row.ask_id} AND l.relation='replaces' ORDER BY b.number`,
        )
        .map((one) => storedInteger(one.number, "ask.number", 1)),
    );
    const [head, text] = await Promise.all([
      readText<HeadText>(topic.head),
      readText<QuestionText>(textOf(row)),
    ]);
    if (!head.ok) return head;
    if (!text.ok) return text;
    const given = answerOf(row);
    const mine = role === "owner" || row.assignee === person;
    return success({
      topic,
      record: {
        topicTitle: head.value?.title ?? null,
        askId: row.ask_id,
        number,
        state: row.state,
        policy: row.policy,
        askedAtMs: askTime(row.asked_ms, "asked_ms"),
        asker: row.asker,
        wording: storedInteger(row.wording, "ask_revision.revision", 1),
        newest: storedInteger(row.newest, "ask.revision", 1),
        words: text.value ? shownWords(text.value) : null,
        answer: given && {
          ...given,
          answerNo: storedInteger(row.answer_no ?? 0n, "ask_answer.answer_no"),
          option: row.option_id ?? "",
          how: row.how,
        },
        replacedBy,
        yours:
          mine &&
          state === "active" &&
          (row.state === "open" || row.state === "answered"),
      },
    });
  }

  return {
    /** Whether only its archiving keeps this agent from the topic. */
    archivedFor: (person: string, topicId: string, reaches: TokenReaches) =>
      readQuery(() => reachesArchived(read, person, topicId, reaches)),

    /** As what this person may open the topic now. It is asked right before a
     * reply leaves, since names are looked up after the words. */
    topicRoleNow: (person: string, topicId: string) =>
      readQuery(() => openedTopic(read, person, topicId)?.role),

    /** The topics whose page this person can open. */
    async listTopicPages(
      person: string,
      state: PageTopic["state"],
      after?: TopicPlace,
    ): Promise<
      RecoveryResult<
        Pick<TopicsListed, "archivedInAll"> & {
          /** The last place that was read, if more stand below it. */
          readonly next: TopicPlace | undefined;
          readonly topics: readonly (TopicsListed["topics"][number] & {
            readonly alone: boolean;
          })[];
        }
      >
    > {
      const rows = readQuery(() =>
        openedTopics(read, person, state, MAX_TOPICS_LISTED + 1, after),
      );
      const listed = rows.slice(0, MAX_TOPICS_LISTED);
      const heads = await textsOf<HeadText>(listed.map(({ head }) => head));
      if (!heads.ok) return heads;
      // Access may have ended while the titles were read, or an owner archived
      // the topic or took it back.
      const { still, archivedInAll } = readQuery(() => ({
        still: stillOpened(
          read,
          person,
          listed.map(({ topicId }) => topicId),
        ),
        archivedInAll: countArchived(read, person),
      }));
      const topics = listed.flatMap(({ topicId, waiting }, at) => {
        const now = still.get(topicId);
        if (now?.state !== state) return [];
        const { role, alone, changedAtMs } = now;
        const title = heads.value[at]?.title ?? null;
        return [{ topicId, title, role, alone, waiting, changedAtMs }];
      });
      // A place of its own, also where that topic or all of them just closed.
      const last = rows.length > listed.length ? listed.at(-1) : undefined;
      const next = last && {
        topicId: last.topicId,
        changedAtMs: last.changedAtMs,
      };
      return success({ topics, next, archivedInAll });
    },

    readTopicPage: (person: string, topicId: string) =>
      ofTopic(person, topicId, pageOf),

    readTopicSettled: (person: string, topicId: string, after: number) =>
      ofTopic(person, topicId, async (topic) => {
        const settled = await settledOf(topicId, after);
        return settled.ok
          ? success({ topic, settled: settled.value })
          : settled;
      }),

    /** More of the journal, or nothing for whoever may not read it. */
    readTopicJournal: (person: string, topicId: string, after: number) =>
      ofTopic(
        person,
        topicId,
        async (
          topic,
        ): Read<{
          readonly topic: PageTopic;
          readonly journal: StoredJournal;
        }> => {
          if (!readsJournal(topic.role)) return success(undefined);
          const journal = await journalOf(topicId, after);
          return journal.ok
            ? success({ topic, journal: journal.value })
            : journal;
        },
      ),

    /** One question in the wording that counts, by its number in the topic. */
    readTopicRecord: (person: string, topicId: string, number: number) =>
      ofTopic(person, topicId, (topic) => questionOf(person, topic, number)),
  };
}
