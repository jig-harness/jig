// Scope: the entries in a topic's history of a kind that this release does not
// know, because a newer one wrote them before somebody went back. Every reader
// leaves them out and says so. Nobody here can tell whether such an entry changed
// what is open, so the topic takes no answer while it holds one, unless the newer
// release marked it: all that it changed stands in rows that this one reads too.
import { type LeftOut, TOPIC_EVENT_KINDS } from "@jig/protocol/topic-calls";
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "./connection.ts";

/** Why a topic takes no answer, no report and no "done" after a way back. */
export const NEWER_STOPS =
  "A newer Hub wrote an entry in this topic that this one does not know. It may change what is open, so the topic takes no answer until the newer Hub is back.";

const KINDS = sql.join(
  TOPIC_EVENT_KINDS.map((what) => sql`${what}`),
  sql`,`,
);

/** Whether an event names a kind that this release never writes. One that names
 * none in words is damaged, not newer, and is read as before. So is one with a
 * NUL or half a letter in it, in small or capital digits: PostgreSQL reads no
 * value from such a record. The search also finds a whole letter of two halves,
 * and these signs as plain text; such an entry stops no answer either. The type
 * comes first, because a very large number is no value there. */
export const IS_NEWER = sql`CASE WHEN json_valid(body) AND instr(body,'\\u'||'0000')=0 AND instr(lower(body),'\\ud')=0 THEN json_type(body,'$.what')='text' AND json_extract(body,'$.what') NOT IN (${KINDS}) ELSE 1=0 END`;

/** What a newer release wrote in a topic after this revision. It stops every
 * answer but for the mark `"open":"stored"`. The rule for that mark is in the
 * schema chapter of the design, under "A new kind of entry". */
const newerAfter = (db: Queries, topicId: string, revision: number) =>
  db
    .all<{ revision: bigint; stops: bigint }>(
      sql`SELECT revision,CASE WHEN json_type(body,'$.open')='text' AND json_extract(body,'$.open')='stored' THEN 0 ELSE 1 END AS stops
        FROM event_record WHERE p='work' AND family='topic-event' AND entity=${topicId} AND revision>${revision} AND ${IS_NEWER}
        ORDER BY revision`,
    )
    .map((row) => ({
      revision: storedInteger(row.revision, "event_record.revision", 1),
      stops: Number(row.stops) === 1,
    }));

/** For each reader and topic, the revision up to which every entry is of a known
 * kind. This release writes no other, so nothing before it is read again. What a
 * newer one wrote is never remembered, and no write relies on this. */
const known = new WeakMap<Queries, Map<string, number>>();
const MAX_KNOWN = 10_000;

/** What these topics leave out, for whoever shows them, each with its last
 * revision as the caller read it. */
export function leftOutOf(
  db: Queries,
  topics: Iterable<readonly [topicId: string, revision: number]>,
): ReadonlyMap<string, LeftOut> {
  const found = new Map<string, LeftOut>();
  let upTo = known.get(db);
  if (!upTo || upTo.size > MAX_KNOWN) {
    upTo = new Map();
    known.set(db, upTo);
  }
  for (const [topicId, revision] of new Map(topics)) {
    const last = upTo.get(topicId) ?? 0;
    if (last === revision) continue;
    // A topic that is shorter than it was is not the one that was looked at.
    const newer = newerAfter(db, topicId, last < revision ? last : 0);
    upTo.set(topicId, newer[0] ? newer[0].revision - 1 : revision);
    if (newer.length)
      found.set(
        topicId,
        newer.some(({ stops }) => stops) ? "no-answers" : "nothing-open",
      );
  }
  return found;
}

/** Whether the topic takes no answer now. A write asks this inside itself and
 * reads every entry: whatever became of the store, it lets no answer through. */
export const stopsAnswers = (tx: Queries, topicId: string): boolean =>
  newerAfter(tx, topicId, 0).some(({ stops }) => stops);
