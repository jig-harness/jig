// Scope: what a session reads of a topic: the short state with which it goes
// on, the brief, the history, one question, and the topics it can find. Each
// reader starts from the topic as the caller reaches it, and looks once more
// when it has the words: waiting for the log takes time, in which the topic can
// close to the caller. Words come only from the verified evidence, and an erased
// text is null.
import {
  MAX_FOUND_TOPICS,
  MAX_RESUME_BYTES,
  MAX_TOPIC_MS,
  NO_CHANGES,
  type OneQuestion,
  type TopicEventKind,
  type TopicHistory,
  type TopicShown,
} from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { purgedThrough } from "./purged.ts";
import { orderTopicOptions } from "../topics/questions.ts";
import {
  first,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { eventBody } from "./source-events.ts";
import {
  ownsTopic,
  reachedTopic,
  reachedTopics,
  stillReached,
  type TokenReaches,
  type TopicPlace,
  type TopicRow,
} from "./topic-rows.ts";
import { topicPersonObject } from "./topic-person-schema.ts";
import {
  type HeadText,
  headTextObject,
  type JournalText,
  type QuestionText,
  type ReadText,
} from "./topic-texts.ts";

export interface TopicReader {
  readonly person: string;
  readonly reaches: TokenReaches;
}
type Shown<View extends TopicShown["view"]> = Extract<
  TopicShown,
  { readonly view: View }
>;
/** Undefined for a topic that is not there for this caller. */
type Answer<View extends TopicShown["view"]> = Promise<
  RecoveryResult<Shown<View> | undefined>
>;

const TITLE_BYTES = 80;
const QUESTION_BYTES = 64;
const NEXT_ACT_BYTES = 240;
/** How many titles one look reads. The next one goes on after them. */
const MAX_TITLES_READ = 100;
/** How often one search looks, when all that it looked at closed meanwhile. */
const MAX_SEARCH_ROUNDS = 3;
/** The mark that stands before every topic and names none. */
const FROM_THE_FIRST = `${MAX_TOPIC_MS}.topic_${"0".repeat(32)}`;

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The text, cut so that it takes at most `max` bytes in the reply. */
function cutTo(text: string, max: number): string {
  if (bytesOf(text) - 2 <= max) return text;
  let kept = "";
  let size = bytesOf("…") - 2;
  for (const one of text) {
    size += bytesOf(one) - 2;
    if (size > max) break;
    kept += one;
  }
  return `${kept.trimEnd()}…`;
}

const headOf = ({ topicId, textRevision, textDigest }: TopicRow) => ({
  objectId: headTextObject(topicId),
  revision: textRevision,
  digest: textDigest,
});

interface AskRow {
  readonly ask_id: string;
  readonly number: bigint;
  readonly state: OneQuestion["state"];
  readonly policy: OneQuestion["policy"];
  readonly device: OneQuestion["device"];
  readonly stopped: bigint;
  readonly asked_ms: bigint;
  readonly due_ms: bigint | null;
  readonly revision: bigint;
  readonly content_digest: string;
  readonly text_object: string;
}
const ASKS = sql`SELECT a.ask_id,a.number,a.state,a.policy,a.device,a.stopped,a.asked_ms,a.due_ms,
    a.revision,a.content_digest,r.text_object
  FROM ask a JOIN ask_revision r ON r.p=a.p AND r.ask_id=a.ask_id AND r.revision=a.revision`;

const textOf = (row: AskRow) => ({
  objectId: row.text_object,
  // Each wording has an object of its own.
  revision: 1,
  digest: row.content_digest,
});
const factsOf = (row: AskRow) => ({
  number: storedInteger(row.number, "ask.number", 1),
  policy: row.policy,
  stopped: Number(row.stopped) === 1,
  dueAtMs: row.due_ms === null ? null : storedInteger(row.due_ms, "ask.due_ms"),
});

interface Search {
  readonly title?: string;
  readonly after?: string;
  readonly most?: number;
}
/** The mark after which a search goes on. It names a topic that the caller has
 * just reached, and no other. */
const markAfter = ({ changedAtMs, topicId }: TopicPlace) =>
  `${changedAtMs}.${topicId}`;
function placeAfter(mark: string): TopicPlace {
  const [changed = "", topicId = ""] = mark.split(".");
  return { changedAtMs: safeInteger(Number(changed), "mark"), topicId };
}

export function topicSessionReads(read: Queries, readText: ReadText) {
  /** The rows keep the number of an erased person, so that is asked too. */
  const isErased = (person: string) =>
    purgedThrough(read, topicPersonObject(person)) > 0;

  const topicFor = ({ person, reaches }: TopicReader, topicId: string) =>
    readQuery(() =>
      isErased(person)
        ? undefined
        : reachedTopic(read, person, topicId, reaches),
    );

  /** What `show` makes of the topic, if the caller reaches it before and after. */
  async function ofTopic<View extends TopicShown["view"]>(
    reader: TopicReader,
    topicId: string,
    show: (topic: TopicRow) => Answer<View>,
  ): Answer<View> {
    const topic = topicFor(reader, topicId);
    if (!topic) return success(undefined);
    const shown = await show(topic);
    return shown.ok && !topicFor(reader, topicId) ? success(undefined) : shown;
  }

  /** What waits for the person, in the order in which they see it. */
  const waitingOf = (topicId: string) =>
    read.all<AskRow>(sql`${ASKS}
      WHERE a.p='work' AND a.topic_id=${topicId} AND a.kind='decision' AND a.closed_ms IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
          WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
            AND b.state NOT IN ('answered','done','withdrawn'))
      ORDER BY a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.number LIMIT 3`);

  const countsOf = (topicId: string) => {
    const row = first<{ open: bigint; stopping: bigint | null }>(
      read,
      sql`SELECT count(*) AS open,SUM(stopped) AS stopping FROM ask
        WHERE p='work' AND topic_id=${topicId} AND kind='decision' AND closed_ms IS NULL`,
    );
    return {
      open: storedInteger(Number(row?.open ?? 0), "open questions"),
      stopping: storedInteger(Number(row?.stopping ?? 0), "stopping questions"),
    };
  };

  /** One look at the caller's topics. With `more` it gives no `next` when every
   * topic that it looked at closed meanwhile: a mark names none of those. */
  async function onePage(
    { person, reaches }: TopicReader,
    { title, after, most = MAX_FOUND_TOPICS }: Search,
  ): Promise<RecoveryResult<Shown<"find">>> {
    const wanted = title?.trim().toLowerCase();
    const place = after === undefined ? undefined : placeAfter(after);
    const titles = wanted ? MAX_TITLES_READ : most;
    // One more than is read says whether the list goes on.
    const reached = readQuery(() =>
      isErased(person)
        ? []
        : reachedTopics(read, person, reaches, titles + 1, place),
    );
    const found: Shown<"find">["topics"][number][] = [];
    let seen = 0;
    for (const topic of reached.slice(0, titles)) {
      if (found.length === most) break;
      seen += 1;
      const head = await readText<HeadText>(headOf(topic));
      if (!head.ok) return head;
      const named = head.value?.title ?? null;
      if (wanted && !named?.toLowerCase().includes(wanted)) continue;
      const { topicId, revision, changedAtMs } = topic;
      found.push({ topicId, title: named, revision, changedAtMs });
    }
    const looked = reached.slice(0, seen);
    const here = readQuery(() =>
      isErased(person)
        ? undefined
        : stillReached(
            read,
            person,
            reaches,
            looked.map(({ topicId }) => topicId),
          ),
    );
    if (!here) return success({ view: "find", topics: [], more: false });
    const topics = found.filter(({ topicId }) => here.has(topicId));
    if (seen === reached.length)
      return success({ view: "find", topics, more: false });
    const last = looked.findLast(({ topicId }) => here.has(topicId));
    return success({
      view: "find",
      topics,
      more: true,
      ...(last ? { next: markAfter(last) } : {}),
    });
  }

  return {
    /** Whether this person may use the topic now. */
    personOwnsTopic: (person: string, topicId: string): boolean =>
      readQuery(() => ownsTopic(read, person, topicId)),

    /** The state of a topic in at most `MAX_RESUME_BYTES`. */
    resumeTopic: (reader: TopicReader, topicId: string, since?: number) =>
      ofTopic<"resume" | "unchanged">(reader, topicId, async (topic) => {
        const { revision, term } = topic;
        if (since === revision)
          return success({
            view: "unchanged",
            topicId,
            revision,
            say: NO_CHANGES,
          });
        const rows = readQuery(() => waitingOf(topicId));
        const counts = readQuery(() => countsOf(topicId));
        const [head, ...asked] = await Promise.all([
          readText<HeadText>(headOf(topic)),
          ...rows.map((row) => readText<QuestionText>(textOf(row))),
        ]);
        if (!head.ok) return head;
        const waiting: Shown<"resume">["waiting"][number][] = [];
        for (const [index, row] of rows.entries()) {
          const text = asked[index];
          if (!text?.ok) return text ?? success(undefined);
          const words = text.value?.question.wording.call.question;
          waiting.push({
            ...factsOf(row),
            question: words === undefined ? null : cutTo(words, QUESTION_BYTES),
          });
        }
        const { title = null, brief } = head.value ?? {};
        const shown = {
          view: "resume" as const,
          topicId,
          revision,
          title: title && cutTo(title, TITLE_BYTES),
          term,
          nextAct: brief ? "" : null,
          cut: false,
          ...counts,
          waiting,
        };
        if (!brief) return success(shown);
        const room = Math.min(
          NEXT_ACT_BYTES,
          MAX_RESUME_BYTES - bytesOf(shown),
        );
        const nextAct = cutTo(brief.nextAct, room);
        return success({ ...shown, nextAct, cut: nextAct !== brief.nextAct });
      }),

    readTopicBrief: (reader: TopicReader, topicId: string) =>
      ofTopic<"brief">(reader, topicId, async (topic) => {
        const head = await readText<HeadText>(headOf(topic));
        if (!head.ok) return head;
        const { title = null, brief = null } = head.value ?? {};
        const { revision } = topic;
        return success({ view: "brief", topicId, revision, title, brief });
      }),

    /** The events after `after`, the first ones first. */
    readTopicHistory: (
      reader: TopicReader,
      topicId: string,
      after: number,
      limit: number,
    ) =>
      ofTopic<"history">(reader, topicId, async (topic) => {
        const most = safeInteger(limit, "limit", 1);
        const rows = readQuery(() =>
          read.all<{ revision: bigint; occurred_ms: bigint; body: string }>(
            sql`SELECT revision,occurred_ms,body FROM event_record
            WHERE p='work' AND family='topic-event' AND entity=${topicId} AND revision>${after}
            ORDER BY revision LIMIT ${most + 1}`,
          ),
        );
        const entries: TopicHistory["entries"][number][] = [];
        for (const row of rows.slice(0, most)) {
          const body = eventBody(row.body) as {
            readonly what: TopicEventKind;
            readonly term: number;
            readonly text?: string;
            readonly digest?: string;
            readonly numbers?: number[];
          };
          const { what, term, text: objectId, digest, numbers } = body;
          const text =
            objectId && digest
              ? await readText<JournalText>({ objectId, revision: 1, digest })
              : undefined;
          if (text && !text.ok) return text;
          entries.push({
            revision: storedInteger(row.revision, "event_record.revision", 1),
            atMs: storedInteger(row.occurred_ms, "event_record.occurred_ms"),
            what,
            term,
            ...(text ? { text: text.value?.text ?? null } : {}),
            ...(numbers ? { numbers } : {}),
          });
        }
        const { revision } = topic;
        const more = rows.length > most;
        return success({ view: "history", topicId, revision, entries, more });
      }),

    /** One question, with its options in the order in which a person sees them. */
    readTopicQuestion: (reader: TopicReader, topicId: string, number: number) =>
      ofTopic<"question">(reader, topicId, async (topic) => {
        const row = readQuery(() =>
          first<AskRow>(
            read,
            sql`${ASKS} WHERE a.p='work' AND a.topic_id=${topicId}
              AND a.kind='decision' AND a.number=${number}`,
          ),
        );
        if (!row) return success(undefined);
        const text = await readText<QuestionText>(textOf(row));
        if (!text.ok) return text;
        return success({
          view: "question",
          topicId,
          revision: topic.revision,
          askId: row.ask_id,
          ...factsOf(row),
          state: row.state,
          device: row.device,
          askedAtMs: storedInteger(row.asked_ms, "ask.asked_ms"),
          words: text.value ? wordsOf(text.value) : null,
        });
      }),

    /** The caller's topics, the last changed first, from the mark `after` on.
     * With `title`, those whose title holds these words. Where all that it looked
     * at closed meanwhile, it looks again, a few times at most. */
    async findTopics(
      reader: TopicReader,
      asked: Search = {},
    ): Promise<RecoveryResult<Shown<"find">>> {
      for (let round = 1; ; round += 1) {
        const page = await onePage(reader, asked);
        if (!page.ok || !page.value.more || page.value.next) return page;
        if (round === MAX_SEARCH_ROUNDS)
          return success({
            ...page.value,
            next: asked.after ?? FROM_THE_FIRST,
          });
      }
    },
  };
}

function wordsOf({ question, optionKeys }: QuestionText) {
  const { wording, combinedOptions = {}, act = null } = question;
  const { options, recommended } = wording.call;
  const ordered = orderTopicOptions(options, recommended, combinedOptions);
  return {
    wording: { ...wording, call: { ...wording.call, options: ordered } },
    holdsUp: question.holdsUp,
    effects: question.effects,
    combinedOptions,
    act,
    optionKeys,
  };
}
