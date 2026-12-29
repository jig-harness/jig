// Scope: the pull requests of which the Hub does not know every issue they
// close, since when, and which issues that may concern. Only the newest state
// of each is kept, and nothing once a read showed the whole list.
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { once } from "./item-facts.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { latestEvent } from "./source-events.ts";
import {
  addInvalidation,
  latestWatermark,
  trustedDelta,
} from "./source-fence.ts";
import type {
  ClosingPull,
  SourceTarget,
  TrustedReadCommit,
} from "./source-model.ts";
import { readRow } from "./source-row.ts";

const FAMILY = "closing-unread";
/** A cut list is read again after this long, and after twice as long each time
 * that it is still cut. */
const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 3_600_000;

const isPull = ({ target }: SourceTarget) => target.startsWith('["pull",');

/** The newest change of the target that a trusted read confirmed, or 0 when
 * that read found it gone: what it closed before says nothing of what it closes
 * once it is back. */
function confirmedWatermark(tx: Queries, { partition, target }: SourceTarget) {
  const row = first<{ watermark: bigint; kind: string | null }>(
    tx,
    sql`SELECT t.watermark,json_extract(t.delta,'$.kind') AS kind FROM invalidation AS t
      WHERE t.p=${partition} AND t.target=${target} AND ${trustedDelta("t")}='trusted'
      ORDER BY t.watermark DESC LIMIT 1`,
  );
  return row && row.kind !== "deletion"
    ? storedInteger(row.watermark, "invalidation.watermark", 1)
    : 0;
}

/** Whether something was heard of the pull after this position. A moved base
 * changes nothing about what it closes. */
const heardAfter = (
  tx: Queries,
  { partition, target }: SourceTarget,
  watermark: number,
) =>
  !!first(
    tx,
    sql`SELECT 1 FROM invalidation AS k
      WHERE k.p=${partition} AND k.target=${target} AND k.watermark>${watermark}
        AND ${trustedDelta("k")} IS NOT 'trusted'
        AND json_extract(k.delta,'$.kind') IS NOT 'mergeability' LIMIT 1`,
  );

function stored(tx: Queries, { partition, target }: SourceTarget) {
  const event = latestEvent(tx, partition, FAMILY, target);
  if (!event) return undefined;
  const { status, watermark, waitMs, holdUntilAtMs } = event.body;
  return {
    isDormant: status !== "open",
    sinceAtMs: event.occurredAtMs,
    watermark: storedInteger(watermark, "closing list watermark"),
    waitMs: storedInteger(waitMs, "closing list wait"),
    holdUntilAtMs:
      holdUntilAtMs === null
        ? null
        : storedInteger(holdUntilAtMs, "closing list hold"),
  };
}

type Kept = NonNullable<ReturnType<typeof stored>>;

function keep(tx: Queries, { partition, target }: SourceTarget, next: Kept) {
  const { sinceAtMs, isDormant, ...state } = next;
  // The refresh queue reads the state as it reads a coverage gap.
  const body = canonicalJson({
    version: 1,
    status: isDormant ? "closed" : "open",
    reason: "incomplete-read",
    ...state,
  });
  tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
    VALUES (${partition},${FAMILY},${target},1,${target},${sinceAtMs},${body})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET
      occurred_ms=excluded.occurred_ms, body=excluded.body`);
}

/** The whole list is known, or the pull can never land again. */
export function closingKnown(tx: Queries, { partition, target }: SourceTarget) {
  tx.run(sql`DELETE FROM event_record
    WHERE p=${partition} AND family=${FAMILY} AND entity=${target}`);
}

/** A read of the pull failed. What an earlier whole read said still stands
 * while nothing was heard of the pull since. Answers whether a row was
 * written. */
export function closingUnread(
  tx: Queries,
  pull: SourceTarget,
  atMs: number,
): boolean {
  if (
    !isPull(pull) ||
    readRow(tx, pull.partition, pull.target)?.columns.source_state === "merged"
  )
    return false;
  const prior = stored(tx, pull);
  const confirmed = prior ? prior.watermark : confirmedWatermark(tx, pull);
  const isKnown = prior !== undefined || confirmed > 0;
  if (isKnown && !heardAfter(tx, pull, confirmed)) return false;
  keep(tx, pull, {
    isDormant: false,
    sinceAtMs: atMs,
    watermark: latestWatermark(tx, pull),
    waitMs: 0,
    holdUntilAtMs: null,
  });
  return true;
}

/** News of a pull that no read ever confirmed, or whose list is not known
 * whole: it may be open again, or close more by now. Without this, nothing would tell of
 * it until it is read, not even after a stop of the Hub. `atMs` is when the Hub
 * kept the news: an issue's list is dated by the Hub's clock, and a connector's
 * clock or count compares with neither it nor the forge's. */
export function closingNeverRead(
  tx: Queries,
  pull: SourceTarget,
  atMs: number,
): boolean {
  if (!isPull(pull)) return false;
  const isDoubtful =
    confirmedWatermark(tx, pull) === 0 || stored(tx, pull) !== undefined;
  return isDoubtful && closingUnread(tx, pull, atMs);
}

/** A listing of the open pulls named this one. That is news of a pull that the
 * Hub does not hold as open, which its own read may fail to settle or never
 * reach. A merged one never opens again. One without a row was never confirmed,
 * so its doubt needs no change, of which every viewer would hear. Answers
 * whether anything was written: a sweep that was cut short lists it again. */
export function closingListedOpen(
  tx: Queries,
  pull: SourceTarget,
  atMs: number,
): boolean {
  const { partition, target } = pull;
  const row = readRow(tx, partition, target);
  const state = row?.columns.source_state;
  if (state === "open" || state === "merged") return false;
  if (row)
    addInvalidation(
      tx,
      partition,
      target,
      canonicalJson({ version: 1, kind: "listing", entity: target }),
    );
  const isKept = closingNeverRead(tx, pull, atMs);
  return row !== undefined || isKept;
}

/** A read showed only a part of the list. It is due again after a wait that
 * grows, which reads that others asked for do not lengthen. */
function closingCut(tx: Queries, pull: SourceTarget, atMs: number) {
  const kept = stored(tx, pull);
  const prior = kept?.isDormant ? undefined : kept;
  const isNews = !prior || heardAfter(tx, pull, prior.watermark);
  if (!isNews && prior.holdUntilAtMs !== null && atMs < prior.holdUntilAtMs)
    return;
  const waitMs =
    isNews || prior.waitMs === 0
      ? FIRST_WAIT_MS
      : Math.min(LONGEST_WAIT_MS, prior.waitMs * 2);
  keep(tx, pull, {
    isDormant: false,
    sinceAtMs: isNews ? atMs : prior.sinceAtMs,
    watermark: latestWatermark(tx, pull),
    waitMs,
    holdUntilAtMs: atMs + waitMs,
  });
}

/** Keep what a trusted read of a pull says of its list. */
export function keepClosingRead(
  tx: Queries,
  { captured, reads: [lead], closingUnread: isCut }: TrustedReadCommit,
  atMs: number,
) {
  if (lead?.kind !== "forge") return;
  const { state } = lead.observation;
  if (!isCut || state === "merged") closingKnown(tx, captured);
  else if (state !== "closed") closingCut(tx, captured, atMs);
  // It cannot land now, and keeps no issue waiting until news of it comes.
  else
    keep(tx, captured, {
      isDormant: true,
      sinceAtMs: atMs,
      watermark: latestWatermark(tx, captured),
      waitMs: 0,
      holdUntilAtMs: null,
    });
}

/** The pulls of a partition with a cut list, as rows of the refresh queue. One
 * that is stale or has an open gap `e` is there already. */
export const cutLists = (partition: string, openGap: SQL) =>
  sql`SELECT c.entity,NULL,c.body,c.occurred_ms FROM event_record AS c
    WHERE c.p=${partition} AND c.family=${FAMILY}
      AND json_extract(c.body,'$.holdUntilAtMs') IS NOT NULL
      AND c.entity NOT IN (SELECT target FROM stale)
      AND NOT EXISTS (SELECT 1 FROM event_record AS e
        WHERE e.p=c.p AND e.entity=c.entity AND ${openGap})`;

interface UnreadPull extends SourceTarget {
  readonly sinceAtMs: number;
  /** It was closed when it was read, and nothing was heard of it since. Then
   * it keeps an issue waiting only if a read showed the issue. */
  readonly isDormant: boolean;
}

/** The unread pulls of one forge, whose repositories lie side by side. */
function unreadPulls(db: Queries, forgeId: string): readonly UnreadPull[] {
  const forge = `repo:[${JSON.stringify(forgeId)}`;
  return once(db, [FAMILY, forgeId], () =>
    db
      .all<SourceTarget & { since: bigint; status: string }>(
        sql`SELECT e.p AS partition,e.entity AS target,e.occurred_ms AS since,
            json_extract(e.body,'$.status') AS status
          FROM partition_head AS h CROSS JOIN event_record AS e
            ON e.p=h.p AND e.family=${FAMILY}
          WHERE h.p>=${`${forge},`} AND h.p<${`${forge}-`}
          ORDER BY e.p,e.entity`,
      )
      .map(({ since, status, ...pull }) => ({
        ...pull,
        isDormant: status !== "open",
        sinceAtMs: storedInteger(since, "closing list time"),
      })),
  );
}

interface OwnList {
  readonly atMs: number;
  /** Null when the list was not whole. */
  readonly pulls: readonly ClosingPull[] | null;
  /** What a list that was not whole did show. */
  readonly shown?: readonly ClosingPull[];
}

/** The issue's own list, as the change that its read confirms keeps it. */
export const closedByDelta = (
  { closedBy: pulls, closedByShown: shown }: TrustedReadCommit,
  atMs: number,
): { closedBy?: OwnList } =>
  pulls === undefined
    ? {}
    : { closedBy: { atMs, pulls, ...(shown?.length ? { shown } : {}) } };

/** The open pulls that close the issue, as its own last read listed them. */
function ownList(db: Queries, { partition, target }: SourceTarget) {
  const row = first<{ delta: string }>(
    db,
    sql`SELECT t.delta FROM invalidation AS t
      WHERE t.p=${partition} AND t.target=${target} AND ${trustedDelta("t")}='trusted'
      ORDER BY t.watermark DESC LIMIT 1`,
  );
  const delta = row && parseStoredJson(row.delta);
  return (delta as { closedBy?: OwnList } | undefined)?.closedBy;
}

/** Why an unread pull keeps an issue waiting: the issue names it, or the
 * issue's own list is older than the doubt, or is not whole either. */
export type ClosingDoubt = "named" | "older-list" | "cut-list";

export interface DoubtedPull extends UnreadPull {
  readonly repositoryId: string;
  readonly number: number;
  /** Nothing once the issue's own newer list leaves the pull out. */
  readonly doubt: ClosingDoubt | undefined;
  /** When the read of the issue began that brought its own list. */
  readonly listedAtMs: number;
  /** When a newer read of the issue may end the doubt. */
  readonly issueDueAtMs: number;
}

/** When to read the issue for the sake of a doubt: a minute after the news, in
 * which the pull may answer for itself, and then each time the doubt is twice
 * as old, or after an hour. The pull's own repository may stay unreadable, and
 * the issue's list no longer names a pull that was closed. */
function issueDueAt(sinceAtMs: number, readAtMs = 0) {
  const waitMs = Math.max(FIRST_WAIT_MS, readAtMs - sinceAtMs);
  return Math.max(sinceAtMs, readAtMs) + Math.min(LONGEST_WAIT_MS, waitMs);
}

/** The unread pulls of the issue's forge, and why each may close it. A list
 * read in the same millisecond in which the doubt began does not settle it. */
export function doubtedPulls(
  db: Queries,
  issue: SourceTarget,
): readonly DoubtedPull[] {
  const unread = unreadPulls(db, issue.partition.slice("tracker:".length));
  if (unread.length === 0) return [];
  const own = ownList(db, issue);
  const listedAtMs = own?.atMs ?? 0;
  const named = new Set(
    (own?.pulls ?? own?.shown)?.map(([id, number]) => `${id}:${number}`),
  );
  const doubtOf = (sinceAtMs: number, name: string) => {
    if (named.has(name)) return "named";
    if (!own || own.atMs <= sinceAtMs) return "older-list";
    return own.pulls ? undefined : "cut-list";
  };
  return unread.map((pull) => {
    const [, repositoryId] = parseStoredJson(
      pull.partition.slice("repo:".length),
    ) as [string, string];
    const [, number] = parseStoredJson(pull.target) as [string, number];
    const doubt = doubtOf(pull.sinceAtMs, `${repositoryId}:${number}`);
    const issueDueAtMs = issueDueAt(pull.sinceAtMs, own?.atMs);
    return { ...pull, repositoryId, number, doubt, listedAtMs, issueDueAtMs };
  });
}
