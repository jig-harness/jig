// Scope: storage readers for topics, decisions, tasks and the shelf, without
// any operation or route yet. Every query tests the reader's membership (and
// role visibility from ADR-0039) inside SQL before counting, sorting or paging,
// writes NULLS LAST so SQLite and PostgreSQL return the same order, and uses
// the chapter's indexes without ANALYZE statistics.
import { sql } from "drizzle-orm/sql";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import {
  first,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { topicPersonId } from "./topic-person-schema.ts";

export type TopicAskKind = "decision" | "task";
export type TopicAskState =
  | "open"
  | "answered"
  | "checking"
  | "done"
  | "replaced"
  | "withdrawn"
  | "expired";
export type TopicAskPolicy = "ordinary" | "protected";
export type TopicAskDevice = "phone" | "computer" | "unstated";
export type TopicAskRelation = "blocks" | "replaces" | "affects";
export type TopicShelfMedia = "page" | "picture" | "pdf" | "video" | "folder";
export type TopicShelfRemovedWhy = "expired" | "deleted" | "erased" | "secret";

export interface TopicAskRow {
  readonly askId: string;
  readonly topicId: string;
  readonly kind: TopicAskKind;
  readonly number: number;
  readonly revision: number;
  readonly contentDigest: string;
  readonly state: TopicAskState;
  readonly policy: TopicAskPolicy;
  readonly recommended: string | null;
  readonly batchId: string;
  readonly device: TopicAskDevice;
  readonly assignee: string;
  readonly stopped: boolean;
  readonly term: number | null;
  readonly answerNo: number;
  readonly askedMs: number;
  readonly dueMs: number | null;
  readonly expiresMs: number | null;
  readonly closedMs: number | null;
}

export interface AnswerableAskQuery {
  readonly actor: string;
  readonly askId: string;
  readonly revision: number;
  readonly contentDigest: string;
  readonly answerSeen: number;
  readonly kind?: TopicAskKind;
}

export interface TopicTimelineEvent {
  readonly revision: number;
  readonly binding: string;
  readonly occurredMs: number;
  readonly body: string;
}

/** Bounded list result: `more` is true when at least one more row exists past
 * the requested limit, so callers never observe a silent cut. */
export interface TopicBoundedList<T> {
  readonly items: readonly T[];
  readonly more: boolean;
}

export interface TopicShelfRow {
  readonly shelfId: string;
  readonly fromVersion: number;
  readonly pinned: boolean;
  readonly changedMs: number;
  readonly latest: number;
  readonly owner: string;
  readonly nameDigest: string;
  readonly seriesDigest: string | null;
  readonly media: TopicShelfMedia;
  readonly manifestDigest: string;
  readonly stillDigest: string | null;
  readonly bytes: number;
  readonly textDigest: string;
  readonly finding: boolean;
  readonly madeMs: number;
  readonly keptBy: string | null;
  readonly expiresMs: number | null;
  readonly removedMs: number | null;
  readonly removedWhy: TopicShelfRemovedWhy | null;
}

export interface TopicAnswerEffect {
  readonly relation: TopicAskRelation;
  readonly peerId: string;
  readonly optionId: string;
  readonly closes: boolean;
}

export interface TopicAnswerEvidence {
  readonly shelfId: string;
  readonly version: number;
  readonly optionId: string;
  readonly media: TopicShelfMedia;
  readonly manifestDigest: string;
  readonly stillDigest: string | null;
  readonly bytes: number;
  readonly textDigest: string;
  readonly removedMs: number | null;
  readonly removedWhy: TopicShelfRemovedWhy | null;
}

export interface TopicShelfVersionAccess {
  readonly shelfId: string;
  readonly version: number;
  readonly owner: string;
  readonly media: TopicShelfMedia;
  readonly manifestDigest: string;
  readonly stillDigest: string | null;
  readonly bytes: number;
  readonly textDigest: string;
  readonly finding: boolean;
  readonly madeMs: number;
  readonly keptBy: string | null;
  readonly expiresMs: number | null;
  readonly removedMs: number | null;
  readonly removedWhy: TopicShelfRemovedWhy | null;
  readonly banned: boolean;
}

interface RawAskRow {
  readonly ask_id: string;
  readonly topic_id: string;
  readonly kind: TopicAskKind;
  readonly number: bigint | number;
  readonly revision: bigint | number;
  readonly content_digest: string;
  readonly state: TopicAskState;
  readonly policy: TopicAskPolicy;
  readonly recommended: string | null;
  readonly batch_id: string;
  readonly device: TopicAskDevice;
  readonly assignee: string;
  readonly stopped: bigint | number;
  readonly term: bigint | number | null;
  readonly answer_no: bigint | number;
  readonly asked_ms: bigint | number;
  readonly due_ms: bigint | number | null;
  readonly expires_ms: bigint | number | null;
  readonly closed_ms: bigint | number | null;
}

interface RawTimelineRow {
  readonly revision: bigint | number;
  readonly binding: string;
  readonly occurred_ms: bigint | number;
  readonly body: string;
}

interface RawShelfRow {
  readonly shelf_id: string;
  readonly from_version: bigint | number;
  readonly pinned: bigint | number;
  readonly changed_ms: bigint | number;
  readonly latest: bigint | number;
  readonly owner: string;
  readonly name_digest: string;
  readonly series_digest: string | null;
  readonly media: TopicShelfMedia;
  readonly manifest_digest: string;
  readonly still_digest: string | null;
  readonly bytes: bigint | number;
  readonly text_digest: string;
  readonly finding: bigint | number;
  readonly made_ms: bigint | number;
  readonly kept_by: string | null;
  readonly expires_ms: bigint | number | null;
  readonly removed_ms: bigint | number | null;
  readonly removed_why: TopicShelfRemovedWhy | null;
}

interface RawEffectRow {
  readonly relation: TopicAskRelation;
  readonly peer_id: string;
  readonly option_id: string;
  readonly closes: bigint | number;
}

interface RawEvidenceRow {
  readonly shelf_id: string;
  readonly version: bigint | number;
  readonly option_id: string;
  readonly media: TopicShelfMedia;
  readonly manifest_digest: string;
  readonly still_digest: string | null;
  readonly bytes: bigint | number;
  readonly text_digest: string;
  readonly removed_ms: bigint | number | null;
  readonly removed_why: TopicShelfRemovedWhy | null;
}

interface RawShelfVersionAccess {
  readonly shelf_id: string;
  readonly version: bigint | number;
  readonly owner: string;
  readonly media: TopicShelfMedia;
  readonly manifest_digest: string;
  readonly still_digest: string | null;
  readonly bytes: bigint | number;
  readonly text_digest: string;
  readonly finding: bigint | number;
  readonly made_ms: bigint | number;
  readonly kept_by: string | null;
  readonly expires_ms: bigint | number | null;
  readonly removed_ms: bigint | number | null;
  readonly removed_why: TopicShelfRemovedWhy | null;
  readonly banned: bigint | number;
}

const ASK_COLUMNS = sql.raw(
  `a.ask_id,a.topic_id,a.kind,a.number,a.revision,a.content_digest,a.state,a.policy,a.recommended,a.batch_id,a.device,a.assignee,a.stopped,a.term,a.answer_no,a.asked_ms,a.due_ms,a.expires_ms,a.closed_ms`,
);

const optionalInteger = (
  value: bigint | number | null,
  field: string,
  minimum = 0,
): number | null =>
  value === null ? null : storedInteger(value, field, minimum);

const toAsk = (row: RawAskRow): TopicAskRow => ({
  askId: row.ask_id,
  topicId: row.topic_id,
  kind: row.kind,
  number: storedInteger(row.number, "ask.number", 1),
  revision: storedInteger(row.revision, "ask.revision", 1),
  contentDigest: row.content_digest,
  state: row.state,
  policy: row.policy,
  recommended: row.recommended,
  batchId: row.batch_id,
  device: row.device,
  assignee: row.assignee,
  stopped: storedInteger(row.stopped, "ask.stopped", 0) === 1,
  term: optionalInteger(row.term, "ask.term", 1),
  answerNo: storedInteger(row.answer_no, "ask.answer_no", 0),
  askedMs: storedInteger(row.asked_ms, "ask.asked_ms", 0),
  dueMs: optionalInteger(row.due_ms, "ask.due_ms", 0),
  expiresMs: optionalInteger(row.expires_ms, "ask.expires_ms", 0),
  closedMs: optionalInteger(row.closed_ms, "ask.closed_ms", 0),
});

const toShelfVersionFields = (row: RawShelfRow | RawShelfVersionAccess) => ({
  owner: row.owner,
  media: row.media,
  manifestDigest: row.manifest_digest,
  stillDigest: row.still_digest,
  bytes: storedInteger(row.bytes, "shelf_version.bytes", 0),
  textDigest: row.text_digest,
  finding: storedInteger(row.finding, "shelf_version.finding", 0) === 1,
  madeMs: storedInteger(row.made_ms, "shelf_version.made_ms", 0),
  keptBy: row.kept_by,
  expiresMs: optionalInteger(row.expires_ms, "shelf_version.expires_ms", 0),
  removedMs: optionalInteger(row.removed_ms, "shelf_version.removed_ms", 0),
  removedWhy: row.removed_why,
});

const toShelfRow = (row: RawShelfRow): TopicShelfRow => ({
  shelfId: row.shelf_id,
  fromVersion: storedInteger(row.from_version, "topic_shelf.from_version", 1),
  pinned: storedInteger(row.pinned, "topic_shelf.pinned", 0) === 1,
  changedMs: storedInteger(row.changed_ms, "topic_shelf.changed_ms", 0),
  latest: storedInteger(row.latest, "shelf_item.latest", 1),
  nameDigest: row.name_digest,
  seriesDigest: row.series_digest,
  ...toShelfVersionFields(row),
});

const toShelfAccess = (
  row: RawShelfVersionAccess,
): TopicShelfVersionAccess => ({
  shelfId: row.shelf_id,
  version: storedInteger(row.version, "shelf_version.version", 1),
  ...toShelfVersionFields(row),
  banned: storedInteger(row.banned, "shelf_banned", 0) === 1,
});

function readLimit(limit: number): number {
  const max = safeInteger(limit, "limit", 1);
  if (max >= Number.MAX_SAFE_INTEGER) {
    return safeInteger(max + 1, "limit", 1);
  }
  return max;
}

function bounded<T>(rows: readonly T[], max: number): TopicBoundedList<T> {
  return rows.length > max
    ? { items: rows.slice(0, max), more: true }
    : { items: rows, more: false };
}

/** Storage readers for topics, decisions, tasks and the shelf. */
export function topicReadOperations(db: Queries) {
  return {
    /** What waits for `principal`: open, unblocked asks in active topics the
     * principal belongs to, ordered stopped-first, due-earliest (`NULLS LAST`),
     * oldest-first. */
    waitingTopicAsks(principal: string, limit = 50): readonly TopicAskRow[] {
      const me = topicPersonId(principal);
      const max = safeInteger(limit, "limit", 1);
      return readQuery(() =>
        db
          .all<RawAskRow>(sql`
            SELECT ${ASK_COLUMNS} FROM ask a
            JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state='active'
            JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
            WHERE a.p='work' AND a.assignee=${me} AND a.closed_ms IS NULL AND NOT EXISTS (
              SELECT 1 FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
              WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
                AND b.state NOT IN ('answered','done','withdrawn'))
            ORDER BY a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.ask_id LIMIT ${max}`)
          .map(toAsk),
      );
    },

    /** Count of asks waiting for `principal`, with membership inside SQL. */
    countWaitingTopicAsks(principal: string): number {
      const me = topicPersonId(principal);
      return readQuery(() => {
        const row = first<{ n: bigint | number }>(
          db,
          sql`
            SELECT count(*) AS n FROM ask a
            JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state='active'
            JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
            WHERE a.p='work' AND a.assignee=${me} AND a.closed_ms IS NULL AND NOT EXISTS (
              SELECT 1 FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
              WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
                AND b.state NOT IN ('answered','done','withdrawn'))`,
        );
        return storedInteger(row?.n ?? 0, "waiting_topic_asks.count", 0);
      });
    },

    /** Whether `actor` may answer this ordinary decision (or mark this task
     * done) at the exact wording, digest and prior answer number they read. */
    answerableTopicAsk(input: AnswerableAskQuery): string | undefined {
      const actor = topicPersonId(input.actor);
      const askId = identifier(input.askId);
      const revision = safeInteger(input.revision, "revision", 1);
      const contentDigest = identifier(input.contentDigest);
      const answerSeen = safeInteger(input.answerSeen, "answerSeen", 0);
      const kind = input.kind ?? "decision";
      const kindFilter =
        kind === "task"
          ? sql`a.kind='task' AND a.policy='ordinary' AND a.state IN ('open','checking')`
          : sql`a.kind='decision' AND a.policy='ordinary' AND a.state IN ('open','answered')`;
      return readQuery(() => {
        const row = first<{ ask_id: string }>(
          db,
          sql`
            SELECT a.ask_id FROM ask a
            JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state='active'
            JOIN topic_member m ON m.p=a.p AND m.principal=${actor} AND m.topic_id=a.topic_id
            WHERE a.p='work' AND a.ask_id=${askId} AND ${kindFilter}
              AND a.revision=${revision} AND a.content_digest=${contentDigest}
              AND a.answer_no=${answerSeen} AND (a.assignee=${actor} OR m.role='owner')
              AND NOT EXISTS (
                SELECT 1 FROM ask_link l JOIN ask b ON b.p=l.p AND b.ask_id=l.ask_id
                WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
                  AND b.state NOT IN ('answered','done','withdrawn'))`,
        );
        return row?.ask_id;
      });
    },

    /** Asks on one topic page, ordered open-first (`closed_ms NULLS FIRST`),
     * then by kind and number. `asked` members see only their own asks. */
    topicPageAsks(
      principal: string,
      topicId: string,
      limit = 100,
    ): readonly TopicAskRow[] {
      const me = topicPersonId(principal);
      const topic = identifier(topicId);
      const max = safeInteger(limit, "limit", 1);
      return readQuery(() =>
        db
          .all<RawAskRow>(sql`
            SELECT ${ASK_COLUMNS} FROM ask a
            JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state<>'deleted'
            JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
            WHERE a.p='work' AND a.topic_id=${topic}
              AND (m.role<>'asked' OR a.assignee=${me})
            ORDER BY a.closed_ms NULLS FIRST,a.kind,a.number LIMIT ${max}`)
          .map(toAsk),
      );
    },

    /** Count of asks visible to `principal` on one topic page. */
    countTopicAsks(principal: string, topicId: string): number {
      const me = topicPersonId(principal);
      const topic = identifier(topicId);
      return readQuery(() => {
        const row = first<{ n: bigint | number }>(
          db,
          sql`
            SELECT count(*) AS n FROM ask a
            JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state<>'deleted'
            JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
            WHERE a.p='work' AND a.topic_id=${topic}
              AND (m.role<>'asked' OR a.assignee=${me})`,
        );
        return storedInteger(row?.n ?? 0, "topic_asks.count", 0);
      });
    },

    /** Timeline events of one topic from `event_record` (`topic-event`).
     * Only for `owner` and `may-lead`, who get every event: one may be a journal
     * entry, and none of those may reach `member` or `asked` (ADR-0039). A
     * person's page asks `topic-page-reads.ts` instead, which gives the journal
     * entries to these two roles, the brief and the questions to `member` as
     * well, and nothing to `asked`. */
    topicPageTimeline(
      principal: string,
      topicId: string,
      afterRevision = 0,
      limit = 100,
    ): readonly TopicTimelineEvent[] {
      const me = topicPersonId(principal);
      const topic = identifier(topicId);
      const after = safeInteger(afterRevision, "afterRevision", 0);
      const max = safeInteger(limit, "limit", 1);
      return readQuery(() =>
        db
          .all<RawTimelineRow>(sql`
            SELECT e.revision,e.binding,e.occurred_ms,e.body FROM event_record e
            JOIN topic t ON t.p=e.p AND t.topic_id=e.entity AND t.state<>'deleted'
            JOIN topic_member m ON m.p=e.p AND m.principal=${me} AND m.topic_id=e.entity
            WHERE e.p='work' AND e.family='topic-event' AND e.entity=${topic}
              AND e.revision>${after} AND m.role IN ('owner','may-lead')
            ORDER BY e.revision LIMIT ${max}`)
          .map((row) => ({
            revision: storedInteger(row.revision, "event_record.revision", 1),
            binding: row.binding,
            occurredMs: storedInteger(
              row.occurred_ms,
              "event_record.occurred_ms",
              0,
            ),
            body: row.body,
          })),
      );
    },

    /** The shelf of one topic, one row per shared item at its latest version
     * when at or above `from_version`, pinned and most-recently-changed first. */
    topicShelfItems(
      principal: string,
      topicId: string,
      limit = 100,
    ): TopicBoundedList<TopicShelfRow> {
      const me = topicPersonId(principal);
      const topic = identifier(topicId);
      const max = readLimit(limit);
      return readQuery(() =>
        bounded(
          db
            .all<RawShelfRow>(sql`
              SELECT ts.shelf_id,ts.from_version,ts.pinned,ts.changed_ms,si.latest,
                si.owner,si.name_digest,si.series_digest,sv.media,sv.manifest_digest,
                sv.still_digest,sv.bytes,sv.text_digest,sv.finding,sv.made_ms,
                sv.kept_by,sv.expires_ms,sv.removed_ms,sv.removed_why
              FROM topic_shelf ts
              JOIN topic t ON t.p=ts.p AND t.topic_id=ts.topic_id AND t.state<>'deleted'
              JOIN topic_member m ON m.p=ts.p AND m.principal=${me} AND m.topic_id=ts.topic_id
              JOIN shelf_item si ON si.p=ts.p AND si.shelf_id=ts.shelf_id
              JOIN shelf_version sv ON sv.p=si.p AND sv.shelf_id=si.shelf_id AND sv.version=si.latest
              WHERE ts.p='work' AND ts.topic_id=${topic}
                AND m.role IN ('owner','may-lead','member') AND si.latest>=ts.from_version
              ORDER BY ts.pinned DESC,ts.changed_ms DESC,ts.shelf_id LIMIT ${max + 1}`)
            .map(toShelfRow),
          max,
        ),
      );
    },

    /** Open questions in topics `principal` belongs to that link to a source
     * item (such as a merged pull request). */
    openAsksForSubject(
      principal: string,
      sourcePartition: string,
      item: string,
      limit = 100,
    ): TopicBoundedList<TopicAskRow> {
      const me = topicPersonId(principal);
      const sourceP = identifier(sourcePartition);
      const target = identifier(item);
      const max = readLimit(limit);
      return readQuery(() =>
        bounded(
          db
            .all<RawAskRow>(sql`
              SELECT DISTINCT ${ASK_COLUMNS} FROM subject_link sl
              JOIN ask a ON a.p=sl.p AND a.ask_id=sl.entry_id AND a.topic_id=sl.topic_id
              JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state<>'deleted'
              JOIN topic_member m ON m.p=sl.p AND m.principal=${me} AND m.topic_id=sl.topic_id
              WHERE sl.p='work' AND sl.source_p=${sourceP} AND sl.item=${target}
                AND a.closed_ms IS NULL AND (m.role<>'asked' OR a.assignee=${me})
              ORDER BY a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.ask_id LIMIT ${max + 1}`)
            .map(toAsk),
          max,
        ),
      );
    },

    /** Links that answering `askId` (with optional `optionId`) frees or closes,
     * visible to `principal`. */
    answerEffects(
      principal: string,
      askId: string,
      optionId = "",
      limit = 100,
    ): TopicBoundedList<TopicAnswerEffect> {
      const me = topicPersonId(principal);
      const ask = identifier(askId);
      const option = optionId === "" ? "" : identifier(optionId);
      const max = readLimit(limit);
      return readQuery(() =>
        bounded(
          db
            .all<RawEffectRow>(sql`
              SELECT l.relation,l.peer_id,l.option_id,l.closes FROM ask_link l
              JOIN topic t ON t.p=l.p AND t.topic_id=l.topic_id AND t.state<>'deleted'
              JOIN topic_member m ON m.p=l.p AND m.principal=${me} AND m.topic_id=l.topic_id
              JOIN ask src ON src.p=l.p AND src.ask_id=l.ask_id
              JOIN ask peer ON peer.p=l.p AND peer.ask_id=l.peer_id
              WHERE l.p='work' AND l.ask_id=${ask}
                AND (l.option_id='' OR l.option_id=${option})
                AND (m.role<>'asked' OR (src.assignee=${me} AND peer.assignee=${me}))
              ORDER BY l.relation,l.peer_id,l.option_id LIMIT ${max + 1}`)
            .map((row) => ({
              relation: row.relation,
              peerId: row.peer_id,
              optionId: row.option_id,
              closes: storedInteger(row.closes, "ask_link.closes", 0) === 1,
            })),
          max,
        ),
      );
    },

    /** One question or task of a topic by its number (e.g. D41). */
    topicAskByNumber(
      principal: string,
      topicId: string,
      kind: TopicAskKind,
      number: number,
    ): TopicAskRow | undefined {
      const me = topicPersonId(principal);
      const topic = identifier(topicId);
      const num = safeInteger(number, "number", 1);
      return readQuery(() => {
        const row = first<RawAskRow>(
          db,
          sql`
            SELECT ${ASK_COLUMNS} FROM ask a
            JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state<>'deleted'
            JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
            WHERE a.p='work' AND a.topic_id=${topic} AND a.kind=${kind} AND a.number=${num}
              AND (m.role<>'asked' OR a.assignee=${me})`,
        );
        return row ? toAsk(row) : undefined;
      });
    },

    /** Shelf versions cited by the wording that was answered in `answerNo`. */
    answerEvidence(
      principal: string,
      askId: string,
      answerNo: number,
      limit = 100,
    ): TopicBoundedList<TopicAnswerEvidence> {
      const me = topicPersonId(principal);
      const ask = identifier(askId);
      const no = safeInteger(answerNo, "answerNo", 1);
      const max = readLimit(limit);
      return readQuery(() =>
        bounded(
          db
            .all<RawEvidenceRow>(sql`
              SELECT c.shelf_id,c.version,c.option_id,sv.media,sv.manifest_digest,
                sv.still_digest,sv.bytes,sv.text_digest,sv.removed_ms,sv.removed_why
              FROM ask_answer aa
              JOIN ask a ON a.p=aa.p AND a.ask_id=aa.ask_id
              JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state<>'deleted'
              JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
              JOIN citation c ON c.p=aa.p AND c.ask_id=aa.ask_id AND c.revision=aa.revision
              JOIN shelf_version sv ON sv.p=c.p AND sv.shelf_id=c.shelf_id AND sv.version=c.version
              WHERE aa.p='work' AND aa.ask_id=${ask} AND aa.answer_no=${no}
                AND (
                  m.role<>'asked'
                  OR (
                    a.assignee=${me}
                    AND (
                      aa.revision=a.revision
                      OR EXISTS (
                        SELECT 1 FROM ask_answer mine
                        WHERE mine.p=aa.p AND mine.ask_id=aa.ask_id
                          AND mine.revision=aa.revision AND mine.actor=${me}
                      )
                    )
                  )
                )
              ORDER BY c.shelf_id,c.version,c.option_id LIMIT ${max + 1}`)
            .map((row) => ({
              shelfId: row.shelf_id,
              version: storedInteger(row.version, "citation.version", 1),
              optionId: row.option_id,
              media: row.media,
              manifestDigest: row.manifest_digest,
              stillDigest: row.still_digest,
              bytes: storedInteger(row.bytes, "shelf_version.bytes", 0),
              textDigest: row.text_digest,
              removedMs: optionalInteger(
                row.removed_ms,
                "shelf_version.removed_ms",
                0,
              ),
              removedWhy: row.removed_why,
            })),
          max,
        ),
      );
    },

    /** Whether `principal` may open `(shelfId, version)`: the item's owner, a
     * topic member when shared from `from_version` on or cited in that topic,
     * or an `asked` participant only when a question now addressed to them
     * cites this exact version in its current wording or the one they answered.
     * Uses `INDEXED BY cited_by` so SQLite without ANALYZE probes `cited_by`
     * rather than scanning the covering primary key of `citation`. */
    canOpenShelfVersion(
      principal: string,
      shelfId: string,
      version: number,
    ): TopicShelfVersionAccess | undefined {
      const me = topicPersonId(principal);
      const shelf = identifier(shelfId);
      const ver = safeInteger(version, "version", 1);
      return readQuery(() => {
        const row = first<RawShelfVersionAccess>(
          db,
          sql`
            SELECT sv.shelf_id,sv.version,si.owner,sv.media,sv.manifest_digest,
              sv.still_digest,sv.bytes,sv.text_digest,sv.finding,sv.made_ms,
              sv.kept_by,sv.expires_ms,sv.removed_ms,sv.removed_why,
              CASE WHEN EXISTS (
                SELECT 1 FROM shelf_banned sb
                WHERE sb.p=sv.p AND sb.file_digest=sv.manifest_digest
              ) OR (
                sv.still_digest IS NOT NULL AND EXISTS (
                  SELECT 1 FROM shelf_banned sb
                  WHERE sb.p=sv.p AND sb.file_digest=sv.still_digest
                )
              ) THEN 1 ELSE 0 END AS banned
            FROM shelf_version sv
            JOIN shelf_item si ON si.p=sv.p AND si.shelf_id=sv.shelf_id
            WHERE sv.p='work' AND sv.shelf_id=${shelf} AND sv.version=${ver}
              AND (
                si.owner=${me}
                OR EXISTS (
                  SELECT 1 FROM topic_shelf ts
                  JOIN topic t ON t.p=ts.p AND t.topic_id=ts.topic_id AND t.state<>'deleted'
                  JOIN topic_member m ON m.p=ts.p AND m.principal=${me} AND m.topic_id=ts.topic_id
                  WHERE ts.p=sv.p AND ts.shelf_id=sv.shelf_id AND ts.from_version<=sv.version
                    AND m.role IN ('owner','may-lead','member')
                )
                OR EXISTS (
                  SELECT 1 FROM citation c INDEXED BY cited_by
                  JOIN ask a ON a.p=c.p AND a.ask_id=c.ask_id
                  JOIN topic t ON t.p=a.p AND t.topic_id=a.topic_id AND t.state<>'deleted'
                  JOIN topic_member m ON m.p=a.p AND m.principal=${me} AND m.topic_id=a.topic_id
                  WHERE c.p=sv.p AND c.shelf_id=sv.shelf_id AND c.version=sv.version
                    AND (
                      m.role IN ('owner','may-lead','member')
                      OR (
                        m.role='asked' AND a.assignee=${me} AND (
                          c.revision=a.revision
                          OR EXISTS (
                            SELECT 1 FROM ask_answer aa
                            WHERE aa.p=a.p AND aa.ask_id=a.ask_id
                              AND aa.revision=c.revision AND aa.actor=${me}
                          )
                        )
                      )
                    )
                )
              )`,
        );
        return row ? toShelfAccess(row) : undefined;
      });
    },
  };
}

/** Resolve an external viewer principal to its opaque topic person number
 * outside SQL before calling `topicReadOperations`, keeping every SQLite and
 * PostgreSQL reader plan on its exact indexes and giving identical empty/absent
 * replies when the person has no joining entry. */
export function topicViewerReads(
  db: Queries,
  findTopicPerson: (
    principalId: string,
  ) => Promise<RecoveryResult<string | undefined>>,
) {
  const reads = topicReadOperations(db);
  async function withPerson<T>(
    principalId: string,
    empty: T,
    run: (personNumber: string) => T,
  ): Promise<RecoveryResult<T>> {
    const found = await findTopicPerson(principalId);
    if (!found.ok) return found;
    if (found.value === undefined) return success(empty);
    return success(run(found.value));
  }
  return {
    waitingTopicAsks: (principalId: string, limit?: number) =>
      withPerson(principalId, [] as readonly TopicAskRow[], (num) =>
        reads.waitingTopicAsks(num, limit),
      ),
    countWaitingTopicAsks: (principalId: string) =>
      withPerson(principalId, 0, (num) => reads.countWaitingTopicAsks(num)),
    answerableTopicAsk: (input: AnswerableAskQuery) =>
      withPerson(input.actor, undefined as string | undefined, (num) =>
        reads.answerableTopicAsk({ ...input, actor: num }),
      ),
    topicPageAsks: (principalId: string, topicId: string, limit?: number) =>
      withPerson(principalId, [] as readonly TopicAskRow[], (num) =>
        reads.topicPageAsks(num, topicId, limit),
      ),
    countTopicAsks: (principalId: string, topicId: string) =>
      withPerson(principalId, 0, (num) => reads.countTopicAsks(num, topicId)),
    topicPageTimeline: (
      principalId: string,
      topicId: string,
      afterRevision?: number,
      limit?: number,
    ) =>
      withPerson(principalId, [] as readonly TopicTimelineEvent[], (num) =>
        reads.topicPageTimeline(num, topicId, afterRevision, limit),
      ),
    topicShelfItems: (principalId: string, topicId: string, limit?: number) =>
      withPerson(
        principalId,
        { items: [], more: false } as TopicBoundedList<TopicShelfRow>,
        (num) => reads.topicShelfItems(num, topicId, limit),
      ),
    openAsksForSubject: (
      principalId: string,
      sourcePartition: string,
      item: string,
      limit?: number,
    ) =>
      withPerson(
        principalId,
        { items: [], more: false } as TopicBoundedList<TopicAskRow>,
        (num) => reads.openAsksForSubject(num, sourcePartition, item, limit),
      ),
    answerEffects: (
      principalId: string,
      askId: string,
      optionId?: string,
      limit?: number,
    ) =>
      withPerson(
        principalId,
        { items: [], more: false } as TopicBoundedList<TopicAnswerEffect>,
        (num) => reads.answerEffects(num, askId, optionId, limit),
      ),
    topicAskByNumber: (
      principalId: string,
      topicId: string,
      kind: TopicAskKind,
      number: number,
    ) =>
      withPerson(principalId, undefined as TopicAskRow | undefined, (num) =>
        reads.topicAskByNumber(num, topicId, kind, number),
      ),
    answerEvidence: (
      principalId: string,
      askId: string,
      answerNo: number,
      limit?: number,
    ) =>
      withPerson(
        principalId,
        { items: [], more: false } as TopicBoundedList<TopicAnswerEvidence>,
        (num) => reads.answerEvidence(num, askId, answerNo, limit),
      ),
    canOpenShelfVersion: (
      principalId: string,
      shelfId: string,
      version: number,
    ) =>
      withPerson(
        principalId,
        undefined as TopicShelfVersionAccess | undefined,
        (num) => reads.canOpenShelfVersion(num, shelfId, version),
      ),
  };
}
