// Scope: how a topic stands for the session that waits for answers in it: what
// of the person's nobody received yet, which questions are open and who leads.
// It reads rows alone, so nobody's words can get into the reply of a wait.
import {
  TASK_EVENTS,
  type TopicWait,
  type TopicWaited,
} from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { countUnheard, newsFor } from "./topic-answer-reads.ts";
import type { AskKind } from "./topic-asks.ts";
import { topicLook, type TopicReader } from "./topic-look.ts";
import type { TopicRow } from "./topic-rows.ts";
import { holdsLead } from "./topic-writes.ts";

export type TopicStanding = Required<
  Omit<TopicWaited, "serverTimeMs" | "againMs">
>;
export type WaitRead =
  | { readonly ok: true; readonly value: TopicStanding }
  | {
      readonly ok: false;
      readonly code:
        | "not-found"
        | "lease-lost"
        | "unknown-question"
        | "unknown-task";
    };

const refused = (
  code: Extract<WaitRead, { ok: false }>["code"],
): Extract<WaitRead, { ok: false }> => ({
  ok: false,
  code,
});

const listOf = (numbers: readonly number[]) =>
  sql.join(
    numbers.map((one) => sql`${one}`),
    sql`,`,
  );

const TASK_KINDS = sql.join(
  TASK_EVENTS.map((what) => sql`${what}`),
  sql`,`,
);

export function topicWaitReads(read: Queries, now: () => number) {
  const { topicFor } = topicLook(read);

  /** The topic as the session that waits leads it now, or why it does not. */
  function topicOf(
    reader: TopicReader,
    { topicId, term, leadKey }: TopicWait,
  ):
    | { readonly ok: true; readonly topic: TopicRow }
    | Extract<WaitRead, { ok: false }> {
    const topic = topicFor(reader, topicId);
    if (!topic) return refused("not-found");
    return holdsLead(topic, { term, leadKey })
      ? { ok: true, topic }
      : refused("lease-lost");
  }

  /** The questions or tasks of a topic: the open ones, or those among these
   * numbers. */
  function numbersOf(
    topicId: string,
    kind: AskKind,
    among?: readonly number[],
  ): number[] {
    const still = among
      ? sql`AND number IN (${listOf(among)})`
      : sql`AND closed_ms IS NULL AND (expires_ms IS NULL OR expires_ms>${now()})`;
    return read
      .all<{ number: bigint }>(
        sql`SELECT number FROM ask
          WHERE p='work' AND topic_id=${topicId} AND kind=${kind} ${still} ORDER BY number`,
      )
      .map(({ number }) => storedInteger(number, "ask.number", 1));
  }

  /** What was said to the entries that a wait names. A question and a task can
   * have one number, so the kind of what was said tells them apart. */
  const said = (kind: AskKind, numbers: readonly number[] = []) =>
    numbers.length
      ? sql`(json_extract(body,'$.number') IN (${listOf(numbers)})
          AND json_extract(body,'$.what') ${kind === "task" ? sql`IN` : sql`NOT IN`} (${TASK_KINDS}))`
      : sql`1=0`;

  /** The last of what the person did that no session received, among what the
   * wait is for. */
  function newestUnread(topic: TopicRow, { numbers, tasks }: TopicWait) {
    const wanted =
      numbers || tasks
        ? sql`AND (${said("decision", numbers)} OR ${said("task", tasks)})`
        : sql``;
    const row = first<{ revision: bigint; occurred_ms: bigint }>(
      read,
      sql`SELECT revision,occurred_ms FROM event_record
        WHERE p='work' AND family='topic-event' AND ${newsFor(topic)} ${wanted}
        ORDER BY revision DESC LIMIT 1`,
    );
    return row
      ? {
          newest: storedInteger(row.revision, "event_record.revision", 1),
          newestAtMs: storedInteger(
            row.occurred_ms,
            "event_record.occurred_ms",
          ),
        }
      : { newest: 0, newestAtMs: null };
  }

  return {
    /** The state of a wait, as the leading session may see it now. */
    readTopicWait: async (
      reader: TopicReader,
      asked: TopicWait,
    ): Promise<WaitRead> =>
      readQuery(() => {
        const found = topicOf(reader, asked);
        if (!found.ok) return found;
        const { topicId, revision } = found.topic;
        const { numbers, tasks } = asked;
        const isUnknown = (kind: AskKind, named: readonly number[] = []) =>
          named.length > 0 &&
          numbersOf(topicId, kind, named).length < new Set(named).size;
        if (isUnknown("decision", numbers)) return refused("unknown-question");
        if (isUnknown("task", tasks)) return refused("unknown-task");
        const isNamed = !!(numbers || tasks);
        const openOf = (kind: AskKind, named: readonly number[] = []) => {
          const open = numbersOf(topicId, kind);
          return isNamed ? open.filter((one) => named.includes(one)) : open;
        };
        return {
          ok: true,
          value: {
            topicId,
            revision,
            ...newestUnread(found.topic, asked),
            unread: countUnheard(read, found.topic),
            open: openOf("decision", numbers),
            openTasks: openOf("task", tasks),
          },
        };
      }),

    /** Why this session may not hear how the topic stands, if it may not any
     * more. A held wait asks right before it replies. */
    topicWaitRefusal(reader: TopicReader, asked: TopicWait) {
      const found = readQuery(() => topicOf(reader, asked));
      return found.ok ? undefined : found.code;
    },

    /** Who leads a topic now: the term, and when it was taken. Undefined for a
     * topic that is not there for this caller. */
    topicLeadNow: (reader: TopicReader, topicId: string) =>
      readQuery(() => {
        if (!topicFor(reader, topicId)) return undefined;
        const row = first<{ term: bigint; taken_ms: bigint }>(
          read,
          sql`SELECT term,taken_ms FROM topic_lead
            WHERE p='work' AND topic_id=${topicId} AND ended_ms IS NULL`,
        );
        return {
          lead: row && {
            term: storedInteger(row.term, "topic_lead.term", 1),
            takenAtMs: storedInteger(row.taken_ms, "topic_lead.taken_ms"),
          },
        };
      }),
  };
}
