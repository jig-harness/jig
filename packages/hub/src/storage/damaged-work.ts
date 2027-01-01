// Scope: how a read that goes past damaged records shows the item that has one:
// by its plain columns, in the place where the healthy item would stand.
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { sql } from "drizzle-orm/sql";
import { pastDamage, tried } from "./past-damage.ts";
import { decodePlainly, plainNumber } from "./plain-item.ts";
import { agentRunOf, managedPulls, openedByWork } from "./publication.ts";
import { pullJudgment } from "./pull-readiness.ts";
import {
  decodeItem,
  type FacetedRow,
  sourceItemFields,
} from "./source-items.ts";
import { checkOwnLinks } from "./source-links.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";
import type { WorkItem } from "./work-items.ts";

/** What the list knows of an item before it loads its records. */
interface Listed {
  readonly workId: string;
  readonly ref: SourceItemRef;
  readonly sourceChangedMs: number;
  readonly sourceOpen: boolean;
}

/** Name a damaged item in what this read has found. */
export function noteDamaged(
  db: Queries,
  workId: string | undefined,
  attempt?: number,
) {
  const found = pastDamage(db)?.found;
  if (!workId || !found) return;
  // An item met as a neighbour first is named again with its attempt.
  const named = found.get(workId);
  if (named && (attempt === undefined || named.attempt !== undefined)) return;
  found.set(workId, { workId, ...(attempt === undefined ? {} : { attempt }) });
}

/** The revision at which the Hub last judged this work, which a row names before
 * the item's own. */
function judgedRevision(db: Queries, workId: string | undefined) {
  const order =
    workId === undefined
      ? undefined
      : first<{ evidence_rev: unknown }>(
          db,
          sql`SELECT evidence_rev FROM work_order WHERE p='work' AND work_id=${workId}`,
        );
  return plainNumber(order?.evidence_rev ?? null, 1) ?? undefined;
}

/** The other end of a link, by its plain columns where the rest is damaged. One
 * that can't be shown at all is as one that nobody may see. */
export function decodePeer(
  db: Queries,
  row: FacetedRow,
): SourceItemView | undefined {
  return tried<SourceItemView | undefined>(
    db,
    () => decodeItem(row),
    () => {
      const workId = workIdOf({ partition: row.p, item: row.item });
      noteDamaged(db, workId);
      return decodePlainly(row, judgedRevision(db, workId))?.item;
    },
  );
}

const rowOf = (db: Queries, { partition, item }: SourceItemRef) =>
  first<FacetedRow>(
    db,
    sql`SELECT ${sourceItemFields} FROM source_item AS i
      WHERE i.p=${partition} AND i.item=${item}`,
  );

export function peerOf(
  db: Queries,
  ref: SourceItemRef,
  read: () => SourceItemView | undefined,
): SourceItemView | undefined {
  return tried(db, read, () => {
    const row = rowOf(db, ref);
    return row && decodePeer(db, row);
  });
}

/** The run behind a linked pull request. A damaged one gives none here, and its
 * own item stands as damaged. */
export const linkedRunOf = (db: Queries, workId: string, attempt: number) =>
  tried(
    db,
    () => agentRunOf(db, workId, attempt),
    () => {
      noteDamaged(db, workId, attempt);
      return undefined;
    },
  );

/** When a pull request's readiness was last checked, which its row shows as a
 * change. A damaged one has no such time, here and in its row. */
export const checkedAt = (
  db: Queries,
  read: () => SourceItemView | undefined,
  nowMs: number,
): number =>
  tried(
    db,
    () => {
      const item = read();
      return item ? (pullJudgment(db, item, nowMs)?.checkedAtMs ?? 0) : 0;
    },
    () => 0,
  );

/** `managedPulls` for an open page. Which pull request a damaged offer or
 * handover led to can't be told. Damage in what all openings share ends the
 * read, as it does on the page. */
export const readablePulls = (db: Queries, ref: SourceItemRef) =>
  tried(
    db,
    () => {
      if (pastDamage(db)) openedByWork(db, []);
      return managedPulls(db, ref);
    },
    () => [],
  );

/** The row's links leave a damaged run out, so the item whose run it is has to
 * say so itself. */
function readOwnRuns(db: Queries, { workId, ref }: Listed) {
  for (const { workId: opener, attempt } of managedPulls(db, ref))
    if (opener === workId && attempt !== undefined)
      agentRunOf(db, opener, attempt);
}

/** A group and the active page show work for an offer that they can't read, so
 * the item says that it is damaged. An offer that an attempt has taken decides
 * nothing any more, unless that attempt ended with a question. */
function readOwnOffers(db: Queries, { workId }: Listed) {
  const damaged = first(
    db,
    sql`SELECT 1 FROM offer AS o WHERE o.p='work' AND o.work_id=${workId}
      AND NOT json_valid(o.payload) AND (o.status IN ('declined','pending','invalidated')
        OR (o.status='claimed' AND EXISTS (SELECT 1 FROM attempt AS a
          WHERE a.p=o.p AND a.work_id=o.work_id AND a.terminal='asked'))) LIMIT 1`,
  );
  if (damaged)
    throw new HubStorageError("invalid-database", "invalid stored offer");
}

const newestAttempt = (db: Queries, workId: string) =>
  first<{
    attempt_no: bigint;
    granted_ms: bigint;
    terminal: string | null;
  }>(
    db,
    sql`SELECT attempt_no,granted_ms,terminal FROM attempt
      WHERE p='work' AND work_id=${workId} ORDER BY attempt_no DESC LIMIT 1`,
  );

/** The newest attempt of work, with which the log names it. */
export function newestAttemptNo(db: Queries, workId: string) {
  const newest = newestAttempt(db, workId);
  return newest && Number(newest.attempt_no);
}

function unreadableItem(
  db: Queries,
  { workId, ref, sourceChangedMs, sourceOpen }: Listed,
  readItem: () => SourceItemView | undefined,
  readOrder: () => WorkItem["order"],
  nowMs: number,
): WorkItem | undefined {
  const row = rowOf(db, ref);
  if (!row) return undefined;
  const newest = newestAttempt(db, workId);
  noteDamaged(db, workId, newest && Number(newest.attempt_no));
  const order = tried(db, readOrder, () => undefined);
  const plain = decodePlainly(row, judgedRevision(db, workId));
  if (!plain) {
    pastDamage(db)?.unlisted.add(workId);
    return undefined;
  }
  return {
    workId,
    item: plain.item,
    unreadable: true,
    lost: plain.lost,
    // Nobody can tell that it is closed by a time that can't be read.
    open:
      sourceOpen || plain.lost.has("closed_ms") || newest?.terminal === null,
    changedAtMs: Math.max(
      sourceChangedMs,
      Number(newest?.granted_ms ?? 0),
      checkedAt(db, readItem, nowMs),
    ),
    ...(order ? { order } : {}),
    controls: [],
  };
}

/** The revision of an item before it is loaded. Past damage an item without one
 * that can be read is listed only if the Hub judged it at a known one, because
 * a row has to name one. The log names it either way. */
export function listedRevision(
  db: Queries,
  workId: string,
  stored: bigint,
): number | undefined {
  if (!pastDamage(db))
    return storedInteger(stored, "source_item.evidence_rev", 1);
  const revision = plainNumber(stored, 1);
  if (revision !== null) return revision;
  noteDamaged(db, workId);
  const judged = judgedRevision(db, workId);
  if (judged === undefined) pastDamage(db)?.unlisted.add(workId);
  return judged;
}

/** One item with all its records, or as one that can't be read. */
export function itemPastDamage(
  db: Queries,
  listed: Listed,
  read: () => WorkItem | undefined,
  ...rest: [
    readItem: () => SourceItemView | undefined,
    readOrder: () => WorkItem["order"],
    nowMs: number,
  ]
): WorkItem | undefined {
  return tried(
    db,
    () => {
      const work = read();
      if (work && pastDamage(db)) {
        checkOwnLinks(db, listed.ref.partition, listed.ref.item);
        readOwnRuns(db, listed);
        readOwnOffers(db, listed);
      }
      return work;
    },
    () => unreadableItem(db, listed, ...rest),
  );
}
