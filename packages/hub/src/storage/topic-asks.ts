// Scope: one question as a person stands to it: whether it is theirs to answer,
// which wording and which answer count now, and what stands in the way. The
// page that shows it and the write that answers it both start here.
import { sql } from "drizzle-orm/sql";
import {
  first,
  type Queries,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { eventBody } from "./source-events.ts";
import type {
  TopicAskDevice,
  TopicAskPolicy,
  TopicAskState,
} from "./topics-reads.ts";
import type { TextReference } from "./topic-texts.ts";

/** A question of an agent, or a task that only a person can do. */
export type AskKind = "decision" | "task";

export interface PersonAsk {
  readonly askId: string;
  readonly topicId: string;
  /** The topic's last revision, and the term of its last lead. */
  readonly topicRevision: number;
  readonly term: number;
  /** The revision up to which the leading session received answers. */
  readonly seen: number;
  readonly head: TextReference;
  readonly number: number;
  readonly state: TopicAskState;
  readonly policy: TopicAskPolicy;
  readonly device: TopicAskDevice;
  readonly stopped: boolean;
  readonly askedAtMs: number;
  /** Who led the topic when it was asked. */
  readonly asker: string;
  readonly dueAtMs: number | null;
  readonly revision: number;
  readonly digest: string;
  readonly textObject: string;
  readonly answerNo: number;
  /** Whether it waits for another question or task. */
  readonly waits: boolean;
  /** Whether this person owns the topic. */
  readonly owns: boolean;
}

interface Raw {
  readonly ask_id: string;
  readonly topic_id: string;
  readonly seq: bigint;
  readonly text_rev: bigint;
  readonly text_digest: string;
  readonly term: bigint;
  readonly seen_seq: bigint;
  readonly number: bigint;
  readonly state: TopicAskState;
  readonly policy: TopicAskPolicy;
  readonly device: TopicAskDevice;
  readonly stopped: bigint;
  readonly asked_ms: bigint;
  readonly asker: string;
  readonly due_ms: bigint | null;
  readonly revision: bigint;
  readonly content_digest: string;
  readonly text_object: string;
  readonly answer_no: bigint;
  readonly waits: bigint;
  readonly role: string;
}

/** Whether `ask a` waits for another entry that is still open. A task that was
 * opened again counts, so what waited for it waits once more. */
export const WAITS = sql`EXISTS (
  SELECT 1 FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
  WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
    AND b.state NOT IN ('answered','done','withdrawn'))`;

/** The questions, or the tasks, that this person may see to answer: those that
 * they were asked, and as the owner those of the whole topic. */
const theirs = (person: string, kind: AskKind) => sql`
  FROM ask a
  JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state='active'
  JOIN topic_member m ON m.p=a.p AND m.principal=${person} AND m.topic_id=a.topic_id
  JOIN ask_revision r ON r.p=a.p AND r.ask_id=a.ask_id AND r.revision=a.revision
  JOIN topic_lead d ON d.p=a.p AND d.topic_id=a.topic_id AND d.term=(
    SELECT MAX(x.term) FROM topic_lead x WHERE x.p=a.p AND x.topic_id=a.topic_id)
  WHERE a.p='work' AND a.kind=${kind} AND (a.assignee=${person} OR m.role='owner')`;

const SELECTED = sql`SELECT a.ask_id,a.topic_id,t.seq,t.text_rev,t.text_digest,d.term,
  (SELECT MAX(s.seen_seq) FROM topic_lead s WHERE s.p=a.p AND s.topic_id=a.topic_id) AS seen_seq,
  a.number,a.state,a.policy,a.device,a.stopped,a.asked_ms,a.due_ms,a.revision,
  a.content_digest,r.text_object,a.answer_no,(SELECT l.principal FROM topic_lead l
    WHERE l.p=a.p AND l.topic_id=a.topic_id AND l.term=a.term) AS asker,CASE WHEN ${WAITS} THEN 1 ELSE 0 END AS waits,m.role`;

const toAsk = (row: Raw): PersonAsk => ({
  askId: row.ask_id,
  topicId: row.topic_id,
  topicRevision: storedInteger(row.seq, "topic.seq", 1),
  term: storedInteger(row.term, "topic_lead.term", 1),
  seen: storedInteger(row.seen_seq, "topic_lead.seen_seq"),
  head: {
    objectId: `topic-brief:${row.topic_id}`,
    revision: storedInteger(row.text_rev, "topic.text_rev", 1),
    digest: row.text_digest,
  },
  number: storedInteger(row.number, "ask.number", 1),
  state: row.state,
  policy: row.policy,
  device: row.device,
  stopped: Number(row.stopped) === 1,
  askedAtMs: storedInteger(row.asked_ms, "ask.asked_ms"),
  asker: row.asker,
  dueAtMs: row.due_ms === null ? null : storedInteger(row.due_ms, "ask.due_ms"),
  revision: storedInteger(row.revision, "ask.revision", 1),
  digest: row.content_digest,
  textObject: row.text_object,
  answerNo: storedInteger(row.answer_no, "ask.answer_no"),
  waits: Number(row.waits) === 1,
  owns: row.role === "owner",
});

/** The question or task, or nothing: absent, hidden and frozen are one answer. */
export function personAsk(
  db: Queries,
  person: string,
  askId: string,
  kind: AskKind = "decision",
): PersonAsk | undefined {
  const row = first<Raw>(
    db,
    sql`${SELECTED} ${theirs(person, kind)} AND a.ask_id=${askId}`,
  );
  return row && toAsk(row);
}

/** Those of these questions that this person may see at this moment. */
export function theirAsks(
  db: Queries,
  person: string,
  askIds: readonly string[],
  kind: AskKind = "decision",
): ReadonlySet<string> {
  if (!askIds.length) return new Set();
  const named = sql.join(
    askIds.map((askId) => sql`${askId}`),
    sql`,`,
  );
  return new Set(
    db
      .all<Pick<Raw, "ask_id">>(
        sql`SELECT a.ask_id ${theirs(person, kind)} AND a.ask_id IN (${named})`,
      )
      .map(({ ask_id }) => ask_id),
  );
}

const OPEN = (person: string, kind: AskKind) =>
  sql`${theirs(person, kind)} AND a.assignee=${person} AND a.closed_ms IS NULL AND NOT ${WAITS}`;

/** The mark after which the list of what waits goes on. It stays good when its
 * question is answered meanwhile. When that one was asked never changes, and it
 * is not in the mark, because the reader may only know the day. */
export const markAfterAsk = ({
  stopped,
  dueAtMs,
  askId,
}: Pick<PersonAsk, "stopped" | "dueAtMs" | "askId">): string =>
  [stopped ? 1 : 0, dueAtMs ?? "-", askId].join(".");

/** What stands after the mark, in the order of `waitingAsks`. A question that is
 * not this person's gives no place, whether it exists or not. The list then
 * goes on with all that is due at the same time, so it leaves none out. */
function afterMark(db: Queries, person: string, kind: AskKind, mark: string) {
  const [stopped = "", due = "", askId = ""] = mark.split(".");
  const placed = (text: string) => safeInteger(Number(text), "mark");
  const last = first<Pick<Raw, "asked_ms" | "number">>(
    db,
    sql`SELECT a.asked_ms,a.number ${theirs(person, kind)} AND a.ask_id=${askId}`,
  );
  const younger = last
    ? sql`(a.asked_ms,a.number,a.ask_id)>(${last.asked_ms},${last.number},${askId})`
    : sql`1=1`;
  const later =
    due === "-"
      ? sql`(a.due_ms IS NULL AND ${younger})`
      : sql`(a.due_ms IS NULL OR a.due_ms>${placed(due)}
          OR (a.due_ms=${placed(due)} AND ${younger}))`;
  return sql`AND (a.stopped<${placed(stopped)} OR (a.stopped=${placed(stopped)} AND ${later}))`;
}

/** What waits for this person, in the order in which to take it, from the
 * first one or from the mark on. */
export const waitingAsks = (
  db: Queries,
  person: string,
  limit: number,
  after?: string,
  kind: AskKind = "decision",
): readonly PersonAsk[] =>
  db
    .all<Raw>(
      sql`${SELECTED} ${OPEN(person, kind)} ${after === undefined ? sql`` : afterMark(db, person, kind, after)}
        ORDER BY a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.number,a.ask_id LIMIT ${limit}`,
    )
    .map(toAsk);

export const countWaitingAsks = (
  db: Queries,
  person: string,
  kind: AskKind = "decision",
): number =>
  storedInteger(
    first<{ n: bigint }>(db, sql`SELECT count(*) AS n ${OPEN(person, kind)}`)
      ?.n ?? 0,
    "waiting questions",
  );

/** One question as a notice needs it: which call asked it and its times. */
export interface AskTimes {
  readonly askId: string;
  readonly batchId: string;
  readonly askedAtMs: number;
  readonly dueAtMs: number | null;
}

/** Of what waits for this person, by the same rule as the Inbox, what was asked
 * since `sinceMs` or whose time ran out between then and `nowMs`. */
export const newlyWaiting = (
  db: Queries,
  person: string,
  sinceMs: number,
  nowMs: number,
): readonly AskTimes[] =>
  db
    .all<Pick<Raw, "ask_id" | "asked_ms" | "due_ms"> & { batch_id: string }>(
      sql`SELECT a.ask_id,a.batch_id,a.asked_ms,a.due_ms ${OPEN(person, "decision")}
        AND (a.asked_ms>=${sinceMs} OR (a.due_ms>=${sinceMs} AND a.due_ms<=${nowMs}))
        ORDER BY a.asked_ms,a.number,a.ask_id`,
    )
    .map((row) => ({
      askId: row.ask_id,
      batchId: row.batch_id,
      askedAtMs: storedInteger(row.asked_ms, "ask.asked_ms"),
      dueAtMs:
        row.due_ms === null ? null : storedInteger(row.due_ms, "ask.due_ms"),
    }));

/** An answer that an agent reported, by the question and its own number there. */
export interface ToldReport {
  readonly askId: string;
  readonly answerNo: number;
}

/** What was reported as this person's answer since `sinceMs`, and what they did
 * not change since. */
export const newlyReported = (
  db: Queries,
  person: string,
  sinceMs: number,
): readonly ToldReport[] =>
  db
    .all<{ ask_id: string; answer_no: bigint }>(
      sql`SELECT w.ask_id,w.answer_no FROM ask_answer w
        JOIN (SELECT a.ask_id,a.answer_no ${theirs(person, "decision")} AND a.state='answered') a
          ON a.ask_id=w.ask_id AND a.answer_no=w.answer_no
        WHERE w.p='work' AND w.how='reported' AND w.actor=${person} AND w.recorded_ms>=${sinceMs}
        ORDER BY w.recorded_ms,w.ask_id`,
    )
    .map((row) => ({
      askId: row.ask_id,
      answerNo: storedInteger(row.answer_no, "ask_answer.answer_no", 1),
    }));

/** A task as a notice needs it. */
export interface TaskTimes {
  readonly askId: string;
  /** The last "done" of a person. A task that was opened again is news again. */
  readonly doneNo: number;
  /** Since when it is open: since it was added, or opened again. */
  readonly openSinceMs: number;
  readonly askedAtMs: number;
  readonly dueAtMs: number | null;
}

/** Of the tasks that wait for this person, what was added or opened again since
 * `sinceMs`, or whose time ran out between then and `nowMs`. */
export const newlyOpenTasks = (
  db: Queries,
  person: string,
  sinceMs: number,
  nowMs: number,
): readonly TaskTimes[] => {
  const since = sql`COALESCE((SELECT w.checked_ms FROM ask_answer w
    WHERE w.p=a.p AND w.ask_id=a.ask_id AND w.answer_no=a.answer_no),a.asked_ms)`;
  return db
    .all<
      Pick<Raw, "ask_id" | "answer_no" | "asked_ms" | "due_ms"> & {
        since_ms: bigint;
      }
    >(
      sql`SELECT a.ask_id,a.answer_no,a.asked_ms,a.due_ms,${since} AS since_ms ${OPEN(person, "task")}
        AND (${since}>=${sinceMs} OR (a.due_ms>=${sinceMs} AND a.due_ms<=${nowMs}))
        ORDER BY a.asked_ms,a.number,a.ask_id`,
    )
    .map((row) => ({
      askId: row.ask_id,
      doneNo: storedInteger(row.answer_no, "ask.answer_no"),
      openSinceMs: storedInteger(row.since_ms, "ask_answer.checked_ms"),
      askedAtMs: storedInteger(row.asked_ms, "ask.asked_ms"),
      dueAtMs:
        row.due_ms === null ? null : storedInteger(row.due_ms, "ask.due_ms"),
    }));
};

/** Of the open questions and tasks that wait for these tasks, the names of those
 * that this person may see at this moment, by task. */
export function theirWaiters(
  db: Queries,
  person: string,
  askIds: readonly string[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const named = sql.join(
    askIds.map((askId) => sql`${askId}`),
    sql`,`,
  );
  const waiters = askIds.length
    ? db.all<
        Pick<Raw, "ask_id" | "number"> & { kind: AskKind; task_id: string }
      >(
        sql`SELECT l.ask_id AS task_id,a.ask_id,a.kind,a.number FROM ask_link l
          JOIN ask a ON a.p=l.p AND a.ask_id=l.peer_id AND a.closed_ms IS NULL
          WHERE l.p='work' AND l.relation='blocks' AND l.ask_id IN (${named})`,
      )
    : [];
  const ids = [...new Set(waiters.map(({ ask_id }) => ask_id))];
  const questions = theirAsks(db, person, ids);
  const tasks = theirAsks(db, person, ids, "task");
  const names = new Map<string, Set<string>>();
  for (const { task_id, ask_id, kind, number } of waiters) {
    if (!questions.has(ask_id) && !tasks.has(ask_id)) continue;
    const ofTask = names.get(task_id) ?? new Set();
    names.set(task_id, ofTask.add(`${kind === "task" ? "T" : "D"}${number}`));
  }
  return names;
}

/** Whether this person has any role in a topic. An archived topic can come back
 * and a frozen one can thaw, so both count. */
export const inAnyTopic = (db: Queries, person: string): boolean =>
  first(
    db,
    sql`SELECT 1 AS one FROM topic_member m
      JOIN topic t ON t.p=m.p AND t.topic_id=m.topic_id AND t.state<>'deleted'
      WHERE m.p='work' AND m.principal=${person} LIMIT 1`,
  ) !== undefined;

/** What was answered or done since `sinceMs`, the last one first. */
export const answeredAsks = (
  db: Queries,
  person: string,
  sinceMs: number,
  limit: number,
  kind: AskKind = "decision",
): readonly PersonAsk[] =>
  db
    .all<Raw>(
      sql`${SELECTED} ${theirs(person, kind)} AND a.state=${kind === "task" ? "done" : "answered"} AND a.ask_id IN (
          SELECT w.ask_id FROM ask_answer w WHERE w.p='work' AND w.recorded_ms>${sinceMs})
        ORDER BY (SELECT MAX(w.recorded_ms) FROM ask_answer w
          WHERE w.p=a.p AND w.ask_id=a.ask_id) DESC,a.ask_id LIMIT ${limit}`,
    )
    .map(toAsk);

/** What was written to a topic at this moment. */
export const eventsAt = (db: Queries, topicId: string, atMs: number) =>
  db
    .all<{ revision: bigint; body: string }>(
      sql`SELECT revision,body FROM event_record WHERE p='work' AND family='topic-event'
        AND binding=${topicId} AND occurred_ms=${atMs}`,
    )
    .map(({ revision, body }) => ({
      revision: Number(revision),
      body: eventBody(body),
    }));

/** The partitions of the repositories and trackers that a question is about.
 * Whoever answers it needs the right to decide in each. */
export const aboutPartitions = (
  db: Queries,
  askId: string,
): readonly string[] =>
  db
    .all<{ source_p: string }>(
      sql`SELECT DISTINCT source_p FROM subject_link
        WHERE p='work' AND entry_id=${askId} AND role='about' ORDER BY source_p`,
    )
    .map(({ source_p }) => source_p);
