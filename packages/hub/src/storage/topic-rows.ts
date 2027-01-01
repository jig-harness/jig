// Scope: the rows that say whose topic it is, who has its lead and what its
// first event names. Every write and every read of a topic starts here, so one
// that is absent, frozen, deleted or somebody else's is one answer: nothing.
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { eventBody } from "./source-events.ts";

export interface TopicRow {
  readonly topicId: string;
  /** The revision of its last event. */
  readonly revision: number;
  readonly lastDecision: number;
  readonly lastTask: number;
  readonly textRevision: number;
  readonly textDigest: string;
  readonly changedAtMs: number;
  /** The term of the present lead, and the digest of the key that proves it. */
  readonly term: number;
  readonly keyDigest: string | null;
  /** The revision up to which the last leading session received answers. */
  readonly seen: number;
  /** What the first event says of the token that made the topic. */
  readonly createdBy: string | undefined;
}

/** Reads the caller's token as it is now, and then says of each topic whether
 * the token uses it. Asked only of topics that the token's person reaches. */
export type TokenReaches = () => (
  topic: Pick<TopicRow, "topicId" | "createdBy">,
) => boolean;

interface Raw {
  readonly topic_id: string;
  readonly seq: bigint;
  readonly last_decision: bigint;
  readonly last_task: bigint;
  readonly text_rev: bigint;
  readonly text_digest: string;
  readonly changed_ms: bigint;
  readonly term: bigint;
  readonly key_digest: string | null;
  readonly seen_seq: bigint;
  readonly body: string;
}

/** The person's own active topics, narrowed by `rest`. */
const owned = (person: string, rest: SQL) => sql`
  SELECT t.* FROM topic_member m
  JOIN topic t ON t.p=m.p AND t.topic_id=m.topic_id AND t.state='active'
  WHERE m.p='work' AND m.principal=${person} AND m.role='owner' ${rest}`;

const selected = (topics: SQL) => sql`
  SELECT t.topic_id,t.seq,t.last_decision,t.last_task,t.text_rev,t.text_digest,t.changed_ms,
    (SELECT MAX(l.term) FROM topic_lead l WHERE l.p=t.p AND l.topic_id=t.topic_id) AS term,
    (SELECT l.key_digest FROM topic_lead l
      WHERE l.p=t.p AND l.topic_id=t.topic_id AND l.ended_ms IS NULL) AS key_digest,
    (SELECT l.seen_seq FROM topic_lead l
      WHERE l.p=t.p AND l.topic_id=t.topic_id ORDER BY l.term DESC LIMIT 1) AS seen_seq,
    e.body
  FROM (${topics}) t
  JOIN event_record e ON e.p=t.p AND e.family='topic-event' AND e.entity=t.topic_id AND e.revision=1`;

function toTopic(row: Raw): TopicRow {
  const { by } = eventBody(row.body);
  return {
    topicId: row.topic_id,
    revision: storedInteger(row.seq, "topic.seq", 1),
    lastDecision: storedInteger(row.last_decision, "topic.last_decision"),
    lastTask: storedInteger(row.last_task, "topic.last_task"),
    textRevision: storedInteger(row.text_rev, "topic.text_rev", 1),
    textDigest: row.text_digest,
    changedAtMs: storedInteger(row.changed_ms, "topic.changed_ms"),
    term: storedInteger(row.term, "topic_lead.term", 1),
    keyDigest: row.key_digest,
    seen: storedInteger(row.seen_seq, "topic_lead.seen_seq"),
    createdBy: typeof by === "string" ? by : undefined,
  };
}

/** The topic, if this person owns it, it is active and the token uses it. */
export function reachedTopic(
  db: Queries,
  person: string,
  topicId: string,
  reaches: TokenReaches,
): TopicRow | undefined {
  const row = first<Raw>(
    db,
    selected(owned(person, sql`AND m.topic_id=${topicId}`)),
  );
  const topic = row && toTopic(row);
  return topic && reaches()(topic) ? topic : undefined;
}

/** A place in the list of a person's topics: right after this one. */
export type TopicPlace = Pick<TopicRow, "changedAtMs" | "topicId">;

/** Up to `most` of a person's own active topics that the token uses, the last
 * changed first. It reads as many rows as it takes to find them, each time ten
 * times as many, because every reading sorts all of the person's topics. */
export function reachedTopics(
  db: Queries,
  person: string,
  reaches: TokenReaches,
  most: number,
  after?: TopicPlace,
): readonly TopicRow[] {
  const uses = reaches();
  const found: TopicRow[] = [];
  let from = after;
  for (let size = most; ; size *= 10) {
    const below = from
      ? sql`AND (t.changed_ms<${from.changedAtMs}
          OR (t.changed_ms=${from.changedAtMs} AND t.topic_id>${from.topicId}))`
      : sql``;
    const order = sql`ORDER BY t.changed_ms DESC,t.topic_id`;
    const rows = db
      .all<Raw>(
        sql`${selected(owned(person, sql`${below} ${order} LIMIT ${size}`))} ${order}`,
      )
      .map(toTopic);
    found.push(...rows.filter(uses));
    if (found.length >= most || rows.length < size) return found.slice(0, most);
    from = rows.at(-1);
  }
}

/** Those of these topics that the person owns, that are active and that the
 * token uses, at this moment. */
export const stillReached = (
  db: Queries,
  person: string,
  reaches: TokenReaches,
  topicIds: readonly string[],
): ReadonlySet<string> => {
  if (!topicIds.length) return new Set();
  const named = sql.join(
    topicIds.map((topicId) => sql`${topicId}`),
    sql`,`,
  );
  return new Set(
    db
      .all<Raw>(selected(owned(person, sql`AND m.topic_id IN (${named})`)))
      .map(toTopic)
      .filter(reaches())
      .map(({ topicId }) => topicId),
  );
};

/** Whether this person owns the topic and it is active. */
export const ownsTopic = (db: Queries, person: string, topicId: string) =>
  first(
    db,
    sql`SELECT 1 AS one FROM topic_member m
      JOIN topic t ON t.p=m.p AND t.topic_id=m.topic_id AND t.state='active'
      WHERE m.p='work' AND m.principal=${person} AND m.topic_id=${topicId} AND m.role='owner'`,
  ) !== undefined;
