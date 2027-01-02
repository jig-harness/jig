// Scope: what is written to a task. The session that leads the topic adds one,
// changes its words, opens it again with a reason and withdraws it. Only the
// person says that it is done, or writes to the agent about it. Each is one
// decision and one entry of the log, and no word stands in it.
import type {
  DoneReceipt,
  TaskDone,
  TaskTell,
  TaskTellReceipt,
} from "@jig/protocol/task-calls";
import {
  type AskedTask,
  MAX_OPEN_TASKS,
  MAX_TASKS_PER_HOUR,
  type TaskReceipt,
} from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import type { RecoveryEvidence } from "../recovery-log/port.ts";
import { first, type Queries, refuse, storedInteger } from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { decidingRevision } from "./source-events.ts";
import { type AnsweringPerson, sayToLead, tooMany } from "./topic-answers.ts";
import { aboutPartitions, type PersonAsk, personAsk } from "./topic-asks.ts";
import { stopsAnswers } from "./topic-newer.ts";
import type { TopicRow } from "./topic-rows.ts";
import {
  entryTextObject,
  type Random,
  randomHex,
  textEvidence,
} from "./topic-texts.ts";
import {
  advance,
  countOf,
  type LedWrite,
  type TopicAuthor,
  topicReceipts,
  topicWriter,
} from "./topic-writes.ts";

const HOUR_MS = 3_600_000;
type Refused = ReturnType<typeof refuse>;
type Keep = (evidence: RecoveryEvidence) => RecoveryEvidence;

/** A task as an agent adds it, with what waits for it and what it waits for. */
export interface NewTask {
  readonly task: AskedTask;
  readonly blocks?: readonly string[];
  readonly after?: readonly string[];
}

interface Entry {
  readonly askId: string;
  readonly state: string;
  readonly revision: number;
  readonly answerNo: number;
}

function entryAt(
  db: Queries,
  topicId: string,
  kind: "decision" | "task",
  number: number,
): Entry | undefined {
  const row = first<{
    ask_id: string;
    state: string;
    revision: bigint;
    answer_no: bigint;
  }>(
    db,
    sql`SELECT ask_id,state,revision,answer_no FROM ask
      WHERE p='work' AND topic_id=${topicId} AND kind=${kind} AND number=${number}`,
  );
  return (
    row && {
      askId: row.ask_id,
      state: row.state,
      revision: storedInteger(row.revision, "ask.revision", 1),
      answerNo: storedInteger(row.answer_no, "ask.answer_no"),
    }
  );
}

/** The entries that people call by these names, or nothing if one is unknown. */
function entriesNamed(
  db: Queries,
  topicId: string,
  names: readonly string[],
): readonly Entry[] | undefined {
  const found = [...new Set(names)].map((name) =>
    entryAt(
      db,
      topicId,
      name.startsWith("T") ? "task" : "decision",
      Number(name.slice(1)),
    ),
  );
  return found.every((one) => one !== undefined) ? found : undefined;
}

/** The names of the open questions and tasks that wait for this entry. */
export const waitingFor = (db: Queries, askId: string): readonly string[] =>
  db
    .all<{ kind: string; number: bigint }>(
      sql`SELECT a.kind,a.number FROM ask_link l
        JOIN ask a ON a.p=l.p AND a.ask_id=l.peer_id AND a.closed_ms IS NULL
        WHERE l.p='work' AND l.ask_id=${askId} AND l.relation='blocks'
        ORDER BY a.kind,a.number`,
    )
    .map(({ kind, number }) => `${kind === "task" ? "T" : "D"}${number}`);

/** Whether one of these waits, over however many steps, for one of `others`. An
 * entry that is closed counts too, because it can open again. */
function waitsFor(
  db: Queries,
  from: readonly string[],
  others: ReadonlySet<string>,
): boolean {
  const seen = new Set(from);
  for (const askId of seen) {
    if (others.has(askId)) return true;
    for (const { ask_id } of db.all<{ ask_id: string }>(
      sql`SELECT ask_id FROM ask_link
        WHERE p='work' AND peer_id=${askId} AND relation='blocks'`,
    ))
      seen.add(ask_id);
  }
  return false;
}

/** Whether the topic holds as many open tasks as one read of them gives. */
const isFull = (db: Queries, topicId: string): boolean =>
  countOf(
    db,
    sql`SELECT count(*) AS n FROM ask WHERE p='work' AND topic_id=${topicId}
      AND kind='task' AND closed_ms IS NULL`,
  ) >= MAX_OPEN_TASKS;

export function topicTaskOperations(
  mutate: RecoveryMutation,
  now: () => number,
  random: Random,
) {
  const written = topicReceipts(mutate, now);
  const writtenTo = topicWriter(mutate, now);

  const keptWords = (
    tx: Queries,
    { wording }: AskedTask,
    keep: Keep,
  ): RecoveryEvidence =>
    keep(
      textEvidence(
        entryTextObject(decidingRevision(tx, "work"), 1, random),
        1,
        { task: wording },
        random,
      ),
    );

  const wordingRow = (
    tx: Queries,
    askId: string,
    version: number,
    text: RecoveryEvidence,
    nowMs: number,
  ) =>
    tx.run(sql`INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
      VALUES ('work',${askId},${version},${text.digest},${text.objectId},${nowMs})`);

  /** One step of the lead with a task that is there, in the state that the step
   * needs. */
  function stepWith(
    author: TopicAuthor,
    at: LedWrite & { readonly number: number },
    needs: "open" | "done",
    step: (
      tx: Queries,
      task: Entry,
      topic: TopicRow,
      nowMs: number,
      keep: Keep,
    ) => Pick<TaskReceipt, "revision" | "version" | "state"> | Refused,
  ) {
    return writtenTo<TaskReceipt>(author, at, at, (tx, topic, nowMs, keep) => {
      const { topicId, term } = topic;
      const { number } = at;
      const task = entryAt(tx, topicId, "task", number);
      if (!task) return refuse("proposal-mismatch");
      if (task.state !== needs) return refuse("attempt-closed");
      const { askId } = task;
      const blocks = waitingFor(tx, askId);
      const made = step(tx, task, topic, nowMs, keep);
      if ("ok" in made) return made;
      return { topicId, term, askId, number, blocks, ...made };
    });
  }

  /** What keeps this person from the task at all. It comes before the receipt
   * of an earlier press, so nobody gets one who lost the right. */
  function closed(tx: Queries, by: AnsweringPerson, askId: string) {
    if (!by.stands()) return refuse("grant-unavailable");
    if (!personAsk(tx, by.person, askId, "task")) return refuse("not-found");
    return by.decidesIn(aboutPartitions(tx, askId))
      ? undefined
      : refuse("outside-scope");
  }

  /** The task, if what the page showed is what stands there now. */
  function standing(
    tx: Queries,
    by: AnsweringPerson,
    seen: Omit<TaskDone, "idempotencyKey">,
  ): { readonly ok: true; readonly task: PersonAsk } | Refused {
    const task = personAsk(tx, by.person, seen.askId, "task");
    if (!task) return refuse("not-found");
    if (task.state !== "open" && task.state !== "done")
      return refuse("attempt-closed");
    if (task.revision !== seen.revision || task.digest !== seen.digest)
      return refuse("stale-revision");
    // Nobody can say what "done" or words are about once they were erased.
    return purgedThrough(tx, task.textObject) > 0
      ? refuse("evidence-purged")
      : { ok: true, task };
  }

  return {
    /** Hand a task to the topic's owner. */
    addTopicTask(
      author: TopicAuthor,
      at: LedWrite,
      { task, blocks = [], after = [] }: NewTask,
    ) {
      return writtenTo<TaskReceipt>(
        author,
        at,
        at,
        (tx, topic, nowMs, keep) => {
          const { topicId, term } = topic;
          const recent = countOf(
            tx,
            sql`SELECT count(*) AS n FROM ask WHERE p='work' AND topic_id=${topicId}
              AND kind='task' AND asked_ms>${nowMs - HOUR_MS}`,
          );
          if (recent >= MAX_TASKS_PER_HOUR || isFull(tx, topicId))
            return refuse("rate-limited");
          const later = entriesNamed(tx, topicId, blocks);
          const before = entriesNamed(tx, topicId, after);
          if (!later || !before) return refuse("proposal-mismatch");
          // What is over waits for nothing, and nothing waits for what ended
          // without an answer.
          if (
            later.some(({ state }) => state !== "open") ||
            before.some(
              ({ state }) => !["open", "answered", "done"].includes(state),
            )
          )
            return refuse("attempt-closed");
          if (
            waitsFor(
              tx,
              before.map(({ askId }) => askId),
              new Set(later.map(({ askId }) => askId)),
            )
          )
            return refuse("exclusive-target-conflict");
          const askId = `ask_${randomHex(random)}`;
          const number = topic.lastTask + 1;
          const text = keptWords(tx, task, keep);
          const { stopped = false, dueAtMs = null, device } = task;
          tx.run(sql`INSERT INTO ask (p,ask_id,topic_id,kind,number,revision,content_digest,state,policy,recommended,
              batch_id,device,assignee,stopped,term,answer_no,asked_ms,due_ms,expires_ms,closed_ms)
            VALUES ('work',${askId},${topicId},'task',${number},1,${text.digest},'open','ordinary',NULL,
              ${`batch_${randomHex(random)}`},${device ?? "unstated"},${author.person},${stopped ? 1 : 0},${term},0,
              ${nowMs},${dueAtMs},NULL,NULL)`);
          wordingRow(tx, askId, 1, text, nowMs);
          for (const [blocker, peer] of [
            ...later.map((one) => [askId, one.askId]),
            ...before.map((one) => [one.askId, askId]),
          ])
            tx.run(sql`INSERT INTO ask_link (p,topic_id,ask_id,relation,peer_id,option_id,closes)
              VALUES ('work',${topicId},${blocker},'blocks',${peer},'',0)`);
          tx.run(sql`UPDATE topic SET last_task=${number}
            WHERE p='work' AND topic_id=${topicId}`);
          const revision = advance(tx, topic, nowMs, "task-added", {
            term,
            number,
          });
          return {
            topicId,
            revision,
            term,
            askId,
            number,
            version: 1,
            state: "open",
            blocks: waitingFor(tx, askId),
          };
        },
      );
    },

    /** Other words for an open task. The old ones stay, and nobody can say of
     * them any more that they are done. */
    reviseTopicTask(
      author: TopicAuthor,
      at: LedWrite & { readonly number: number },
      task: AskedTask,
    ) {
      return stepWith(
        author,
        at,
        "open",
        (tx, { askId, revision: old }, topic, nowMs, keep) => {
          const { topicId, term } = topic;
          const { number } = at;
          const version = old + 1;
          const text = keptWords(tx, task, keep);
          const { stopped = false, dueAtMs = null, device } = task;
          wordingRow(tx, askId, version, text, nowMs);
          tx.run(sql`UPDATE ask SET revision=${version},content_digest=${text.digest},
              device=${device ?? "unstated"},stopped=${stopped ? 1 : 0},due_ms=${dueAtMs}
            WHERE p='work' AND topic_id=${topicId} AND ask_id=${askId}`);
          const revision = advance(tx, topic, nowMs, "task-revised", {
            term,
            number,
            version,
          });
          return { revision, version, state: "open" };
        },
      );
    },

    /** The session looked, and it is not done. The person's word stays in the
     * record, with what the session found. Whatever is still open and waited
     * for the task waits again. */
    reopenTopicTask(
      author: TopicAuthor,
      at: LedWrite & { readonly number: number },
      reason: string,
    ) {
      return stepWith(
        author,
        at,
        "done",
        (tx, { askId, answerNo, revision: version }, topic, nowMs, keep) => {
          const { term } = topic;
          if (isFull(tx, topic.topicId)) return refuse("rate-limited");
          const { objectId, digest } = keep(
            textEvidence(
              entryTextObject(decidingRevision(tx, "work"), 1, random),
              1,
              { text: reason },
              random,
            ),
          );
          tx.run(sql`UPDATE ask SET state='open',closed_ms=NULL
            WHERE p='work' AND ask_id=${askId}`);
          tx.run(sql`UPDATE ask_answer SET outcome='not-done',checked_ms=${nowMs}
            WHERE p='work' AND ask_id=${askId} AND answer_no=${answerNo}`);
          const revision = advance(tx, topic, nowMs, "task-reopened", {
            term,
            number: at.number,
            answerNo,
            text: objectId,
            digest,
          });
          return { revision, version, state: "open" };
        },
      );
    },

    /** Nobody has to do it any more. What waited for it is free. */
    withdrawTopicTask(
      author: TopicAuthor,
      at: LedWrite & { readonly number: number },
    ) {
      return stepWith(
        author,
        at,
        "open",
        (tx, { askId, revision: version }, topic, nowMs) => {
          tx.run(sql`UPDATE ask SET state='withdrawn',closed_ms=${nowMs}
            WHERE p='work' AND ask_id=${askId}`);
          const revision = advance(tx, topic, nowMs, "task-withdrawn", {
            term: topic.term,
            number: at.number,
          });
          return { revision, version, state: "withdrawn" };
        },
      );
    },

    /** The person says that it is done. Nothing checks it, and the record says
     * that it rests on their word. */
    endTopicTask(by: AnsweringPerson, asked: TaskDone) {
      const { askId, doneSeen } = asked;
      return written<DoneReceipt>(
        by,
        (tx) => closed(tx, by, askId),
        () => true,
        (tx, nowMs) => {
          const now = standing(tx, by, asked);
          if (!now.ok) return now;
          const { task } = now;
          if (task.state === "done") return refuse("already-consumed");
          // It was done and opened again since the page read it.
          if (task.answerNo !== doneSeen) return refuse("stale-revision");
          if (stopsAnswers(tx, task.topicId)) return refuse("newer-entry");
          if (task.waits) return refuse("exclusive-target-conflict");
          if (tooMany(tx, by.person, nowMs)) return refuse("rate-limited");
          const doneNo = doneSeen + 1;
          tx.run(sql`INSERT INTO ask_answer (p,ask_id,answer_no,revision,content_digest,option_id,actor,
              reporter,how,text_digest,recorded_ms,outcome,checked_ms)
            VALUES ('work',${askId},${doneNo},${task.revision},${task.digest},'done',${by.person},
              NULL,'browser',NULL,${nowMs},'on-word',NULL)`);
          tx.run(sql`UPDATE ask SET state='done',answer_no=${doneNo},closed_ms=${nowMs}
            WHERE p='work' AND ask_id=${askId}`);
          const { topicId, term, number } = task;
          advance(
            tx,
            { topicId, revision: task.topicRevision },
            nowMs,
            "task-done",
            { term, number, answerNo: doneNo },
          );
          return { ok: true, receipt: { askId, doneNo, recordedAtMs: nowMs } };
        },
      );
    },

    /** Say something to the leading session, such as why it can't be done. It
     * closes nothing. */
    tellAboutTask(by: AnsweringPerson, asked: TaskTell) {
      const { askId } = asked;
      return written<TaskTellReceipt>(
        by,
        (tx) => closed(tx, by, askId),
        () => true,
        (tx, nowMs, keep) => {
          const now = standing(tx, by, asked);
          if (!now.ok) return now;
          const { task } = now;
          if (task.answerNo !== asked.doneSeen) return refuse("stale-revision");
          if (tooMany(tx, by.person, nowMs)) return refuse("rate-limited");
          const tellId = sayToLead(
            tx,
            {
              ask: task,
              person: by.person,
              what: "task-words",
              text: asked.text,
              nowMs,
            },
            keep,
            random,
          );
          return { ok: true, receipt: { askId, tellId, recordedAtMs: nowMs } };
        },
      );
    },
  };
}
