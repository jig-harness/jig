// Scope: a topic as a person who opens its page stands to it: which role they
// have, and whether it is there for them at all. Absent, frozen, deleted, not
// shared, and shared only as one question are one answer: nothing. An archived
// topic is there to read. What an agent reaches is in topic-rows.ts.
import type { TopicRole } from "@jig/protocol/topic-page";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import { eventBody } from "./source-events.ts";
import { topicPersonObject } from "./topic-person-schema.ts";
import type { TokenReaches } from "./topic-rows.ts";
import { headTextObject, type TextReference } from "./topic-texts.ts";

export interface PageTopic {
  readonly topicId: string;
  readonly state: "active" | "archived";
  readonly role: TopicRole;
  /** Whether nobody else has or had a part in it, so that each time in it is
   * this person's own. */
  readonly alone: boolean;
  readonly revision: number;
  readonly head: TextReference;
  readonly changedAtMs: number;
}
/** Where a topic stood in the list when it was read. */
export type TopicPlace = Pick<PageTopic, "topicId" | "changedAtMs">;
interface Raw {
  readonly topic_id: string;
  readonly state: PageTopic["state"];
  readonly role: TopicRole;
  readonly others: bigint;
  readonly seq: bigint;
  readonly text_rev: bigint;
  readonly text_digest: string;
  readonly changed_ms: bigint;
}

// Whoever led, answered or wrote and was removed since had a part in it too.
// SQLite keeps the order of a CROSS JOIN: the questions first.
const COLUMNS = sql`t.topic_id,t.state,m.role,t.seq,t.text_rev,t.text_digest,t.changed_ms,
  CASE WHEN EXISTS (SELECT 1 FROM topic_member o
      WHERE o.p=t.p AND o.topic_id=t.topic_id AND o.principal<>m.principal)
    OR EXISTS (SELECT 1 FROM topic_lead l
      WHERE l.p=t.p AND l.topic_id=t.topic_id AND l.principal<>m.principal)
    OR EXISTS (SELECT 1 FROM ask a CROSS JOIN ask_answer w
      WHERE a.p=t.p AND a.topic_id=t.topic_id AND w.p=a.p AND w.ask_id=a.ask_id AND w.actor<>m.principal)
    OR EXISTS (SELECT 1 FROM entry_comment c
      WHERE c.p=t.p AND c.topic_id=t.topic_id AND c.author<>m.principal)
    THEN 1 ELSE 0 END AS others`;
/** The topics whose page this person opens. */
const opened = (person: string) => sql`FROM topic_member m
  JOIN topic t ON t.p=m.p AND t.topic_id=m.topic_id
  WHERE m.p='work' AND m.principal=${person} AND m.role IN ('owner','may-lead','member')`;

const toTopic = (row: Raw): PageTopic => ({
  topicId: row.topic_id,
  state: row.state,
  role: row.role,
  alone: Number(row.others) === 0,
  revision: storedInteger(row.seq, "topic.seq", 1),
  head: {
    objectId: headTextObject(row.topic_id),
    revision: storedInteger(row.text_rev, "topic.text_rev", 1),
    digest: row.text_digest,
  },
  changedAtMs: storedInteger(row.changed_ms, "topic.changed_ms"),
});

/** The rows keep the number of an erased person, so that is asked too. */
const isErased = (db: Queries, person: string) =>
  purgedThrough(db, topicPersonObject(person)) > 0;

/** The topic, if this person may open its page at this moment. */
export function openedTopic(
  db: Queries,
  person: string,
  topicId: string,
): PageTopic | undefined {
  if (isErased(db, person)) return undefined;
  const row = first<Raw>(
    db,
    sql`SELECT ${COLUMNS} ${opened(person)} AND m.topic_id=${topicId}
      AND t.state IN ('active','archived')`,
  );
  return row && toTopic(row);
}

/** Those of these topics that this person may open at this moment. */
export function stillOpened(
  db: Queries,
  person: string,
  topicIds: readonly string[],
): ReadonlyMap<string, PageTopic> {
  if (!topicIds.length || isErased(db, person)) return new Map();
  const named = sql.join(
    topicIds.map((topicId) => sql`${topicId}`),
    sql`,`,
  );
  return new Map(
    db
      .all<Raw>(
        sql`SELECT ${COLUMNS} ${opened(person)} AND m.topic_id IN (${named})
          AND t.state IN ('active','archived')`,
      )
      .map((row) => [row.topic_id, toTopic(row)]),
  );
}

/** A person's topics in this state, the last changed first, with how many
 * questions wait in each. `after` is a place, whatever stands there now. */
export function openedTopics(
  db: Queries,
  person: string,
  state: PageTopic["state"],
  limit: number,
  after?: TopicPlace,
): readonly (PageTopic & { readonly waiting: number })[] {
  if (isErased(db, person)) return [];
  const below = after
    ? sql`AND (t.changed_ms<${after.changedAtMs}
        OR (t.changed_ms=${after.changedAtMs} AND t.topic_id>${after.topicId}))`
    : sql``;
  return db
    .all<Raw & { readonly waiting: bigint }>(
      sql`SELECT x.*,(SELECT count(*) FROM ask a WHERE a.p='work' AND a.topic_id=x.topic_id
          AND a.closed_ms IS NULL AND a.kind='decision') AS waiting
        FROM (SELECT ${COLUMNS} ${opened(person)} AND t.state=${state} ${below}
          ORDER BY t.changed_ms DESC,t.topic_id LIMIT ${limit}) x
        ORDER BY x.changed_ms DESC,x.topic_id`,
    )
    .map((row) => ({
      ...toTopic(row),
      waiting: storedInteger(row.waiting, "open questions"),
    }));
}

export const countArchived = (db: Queries, person: string): number =>
  isErased(db, person)
    ? 0
    : storedInteger(
        first<{ n: bigint }>(
          db,
          sql`SELECT count(*) AS n ${opened(person)} AND t.state='archived'`,
        )?.n ?? 0,
        "archived topics",
      );

/** Whether an agent's token uses this topic and only its archiving keeps the
 * agent out, so that Jig can say so. */
export function reachesArchived(
  db: Queries,
  person: string,
  topicId: string,
  reaches: TokenReaches,
): boolean {
  if (isErased(db, person)) return false;
  const row = first<{ body: string }>(
    db,
    // The first event names the token that made the topic.
    sql`SELECT (SELECT e.body FROM event_record e WHERE e.p='work' AND e.family='topic-event'
        AND e.entity=t.topic_id AND e.revision=1) AS body
      ${opened(person)} AND m.role='owner' AND m.topic_id=${topicId} AND t.state='archived'`,
  );
  if (!row) return false;
  const { by } = eventBody(row.body);
  const createdBy = typeof by === "string" ? by : undefined;
  return reaches()({ topicId, createdBy });
}
