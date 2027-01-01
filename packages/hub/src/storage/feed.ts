// Scope: what a viewer's feed reads: where it stands, which work changed since
// then, and the copied rows of a snapshot that needs more than one page. The
// caller applies the viewer's scope to every row it builds from them.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { REPAIR_READ_BOUND_MS } from "../drives/round.ts";
import { followupWaitDeadlinesAfter } from "./followup-waits.ts";
import { askedRoundDeadlinesAfter } from "./one-more-round.ts";
import {
  type Decision,
  first,
  HubStorageError,
  type Queries,
  readQuery,
  storedInteger,
} from "./connection.ts";
import { AWAITED_ISSUE } from "./awaited-issue.ts";
import {
  dashboardUnfinishedWork,
  dashboardDeadline,
} from "./dashboard-attention.ts";
import { FEED_DECISIONS, type FeedChange, ordersOn } from "./feed-changes.ts";
import { heldBackDeadlinesAfter } from "./held-back.ts";
import type { RepairHostsChanged } from "./host-load.ts";
import { changedRepairPlaces } from "./repair-place-feed.ts";
import type { managedPullRoster } from "./followup.ts";
import { RESULT_AWAY_MS, resultsOwedByHosts } from "./lapse.ts";
import { measurementPurgeStamp } from "./measurement/erased.ts";
import { liveMergeWish } from "./merge-pulls.ts";
import {
  readMergeWish,
  readMergeWishRow,
  type StoredMergeWish,
} from "./merge-wish-rows.ts";
import { readablePulls } from "./damaged-work.ts";
import { pastDamage } from "./past-damage.ts";
import { expiredReviewPermissions } from "./pull-readiness.ts";
import { readinessDeadlinesAfter } from "./readiness-attempt.ts";
import { repairWaitDeadlinesAfter } from "./round-waits.ts";
import { standingWaitDeadlinesAfter } from "./standing-waits.ts";
import { offerPayloadOf, parseStoredJson } from "./records.ts";
import { readPosition } from "./recovery-position.ts";
import { sourceIneligibleDeadlinesAfter } from "./repo-hold-labels.ts";
import type { SourceItemView } from "./source-model.ts";
import { controlInForce } from "./work.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import {
  type WorkRepository,
  within,
  workRepositoryContains,
  workRepositoryMatches,
} from "./work-repositories.ts";

export const SNAPSHOT_LIFETIME_MS = 5 * 60_000;
/** Snapshots kept for one viewer. A new one drops the oldest. */
const SNAPSHOTS_PER_VIEWER = 4;

/** The last decision a reader has seen, and when it looked. A lease, an offer
 * or a hold can end between two reads without a decision. */
export interface FeedPosition {
  readonly serial: number;
  readonly atMs: number;
  readonly purgeStamp?: string;
}

export interface FeedChanges {
  readonly position: FeedPosition;
  /** Each changed work ID with the repositories it left. */
  readonly work: ReadonlyMap<string, readonly string[]>;
  readonly canWait: boolean;
}

/** Whose snapshot it is, and of which query. */
export interface SnapshotKey {
  readonly principalId: string;
  readonly grantRevision: number;
  readonly scopeDigest: string;
  readonly audience: string;
  readonly queryDigest: string;
}

export interface SnapshotRow {
  readonly sort: string;
  readonly workId: string;
  readonly body: string;
}

export interface SnapshotContent {
  readonly position: FeedPosition;
  /** The repositories whose items its rows may show. */
  readonly repositoryIds: readonly string[];
  readonly rows: readonly SnapshotRow[];
  readonly inboxStamp?: string;
  readonly inbox?: readonly ViewerInboxItem[];
  readonly inboxTruncated?: boolean;
}

export interface SnapshotPage {
  readonly rows: readonly SnapshotRow[];
  readonly total: number;
  readonly position: FeedPosition;
  readonly inboxStamp?: string;
  readonly inbox?: readonly ViewerInboxItem[];
  readonly inboxTruncated?: boolean;
}

type KeepDerived = <T>(
  run: (db: Queries) => T,
) => Promise<
  { ok: true; changed: true; value: T } | Extract<Decision, { ok: false }>
>;

const list = (values: Iterable<string>) => JSON.stringify([...values]);

const owned = (key: SnapshotKey) =>
  sql`p='work' AND principal=${key.principalId} AND grant_rev=${key.grantRevision}
    AND scope_digest=${key.scopeDigest} AND audience=${key.audience}
    AND operation='viewer.snapshot' AND query_digest=${key.queryDigest}`;

function storedHeader(body: string): {
  readonly position: FeedPosition;
  readonly inboxStamp?: string;
  readonly inbox?: readonly ViewerInboxItem[];
  readonly inboxTruncated?: boolean;
} {
  const value = parseStoredJson(body) as
    | (Partial<FeedPosition> & {
        readonly inboxStamp?: unknown;
        readonly inbox?: unknown;
        readonly inboxTruncated?: unknown;
      })
    | null;
  if (typeof value?.serial !== "number" || typeof value.atMs !== "number")
    throw new HubStorageError("invalid-database", "invalid stored feed place");
  return {
    position: {
      serial: value.serial,
      atMs: value.atMs,
      ...(typeof value.purgeStamp === "string"
        ? { purgeStamp: value.purgeStamp }
        : {}),
    },
    ...(typeof value.inboxStamp === "string"
      ? { inboxStamp: value.inboxStamp }
      : {}),
    ...(Array.isArray(value.inbox)
      ? { inbox: value.inbox as readonly ViewerInboxItem[] }
      : {}),
    ...(typeof value.inboxTruncated === "boolean"
      ? { inboxTruncated: value.inboxTruncated }
      : {}),
  };
}

/** Work whose lease, offer or readiness ended in this time, and the targets of
 * the holds that did. */
function lapsed(
  db: Queries,
  fromMs: number,
  toMs: number,
  repositoryIds?: readonly WorkRepository[],
) {
  const ended = sql`expires_ms>${fromMs} AND expires_ms<=${toMs}`;
  const work = db.all<{ id: string }>(
    sql`SELECT work_id AS id FROM attempt WHERE p='work' AND terminal IS NULL AND ${ended}
      UNION SELECT work_id FROM offer WHERE p='work' AND status='pending' AND ${ended}
      UNION SELECT id FROM (${sourceIneligibleDeadlinesAfter(fromMs)}) WHERE at<=${toMs}
      UNION SELECT id FROM (${followupWaitDeadlinesAfter(fromMs)}) WHERE at<=${toMs}
      UNION SELECT pull_id FROM merge_wish WHERE p='work'
        AND json_extract(body,'$.wish.stage') IN ('waiting','checking','sending')
        AND json_extract(body,'$.wish.endsAtMs')>${fromMs}
        AND json_extract(body,'$.wish.endsAtMs')<=${toMs}`,
  );
  const unready = db.all<{ partition: string; item: string }>(
    sql`SELECT p AS partition,item FROM source_item
      WHERE p>='repo:' AND p<'repo;' AND source_kind='pull'
        AND readiness_expires>${fromMs} AND readiness_expires<=${toMs}
      UNION ${expiredReviewPermissions(fromMs, toMs, repositoryIds)}
      UNION SELECT partition,item FROM (${readinessDeadlinesAfter(fromMs)}) WHERE at<=${toMs}
      UNION SELECT partition,item FROM (${repairWaitDeadlinesAfter(fromMs)}) WHERE at<=${toMs}
      UNION SELECT partition,item FROM (${standingWaitDeadlinesAfter(fromMs)}) WHERE at<=${toMs}
      UNION SELECT partition,item FROM (${heldBackDeadlinesAfter(fromMs)}) WHERE at<=${toMs}
      UNION SELECT partition,item FROM (${askedRoundDeadlinesAfter(fromMs, REPAIR_READ_BOUND_MS)}) WHERE at<=${toMs}`,
  );
  const targets = db.all<{ id: string }>(
    sql`SELECT DISTINCT target AS id FROM control_request WHERE p='work'
      AND ${controlInForce(fromMs)} AND NOT (${controlInForce(toMs)})`,
  );
  return {
    work: [
      ...work.map(({ id }) => id),
      ...unready.map(workIdOf).filter((id) => id !== undefined),
    ],
    targets: targets.map(({ id }) => id),
  };
}

/** The work at the other end of every link of an item, whichever states it,
 * and of the pull requests that attempts opened. */
function linkedIds(db: Queries, workId: string): readonly string[] {
  const ref = sourceItemOf(workId);
  if (!ref) return [];
  const stated = db
    .all<{ partition: string; item: string }>(
      sql`SELECT peer_p AS partition,peer AS item FROM item_edge
          WHERE p=${ref.partition} AND item=${ref.item}
        UNION SELECT p,item FROM item_edge
          WHERE peer_p=${ref.partition} AND peer=${ref.item}`,
    )
    .map(workIdOf)
    .filter((id) => id !== undefined);
  const opened = readablePulls(db, ref).map((found) =>
    found.pullId === workId ? found.workId : found.pullId,
  );
  return [...stated, ...opened];
}

/** Whether a reader may see an item, or could before it left. A row shows
 * details of the items it is linked to, so it changes with them, but a change
 * of an item the reader may not see gives no sign on the other end. */
function shows(
  db: Queries,
  workId: string,
  left: readonly string[],
  repositoryIds: readonly WorkRepository[],
): boolean {
  const ref = sourceItemOf(workId);
  if (!ref) return false;
  const bound = first<{ repo: string | null }>(
    db,
    sql`SELECT repo FROM source_item WHERE p=${ref.partition} AND item=${ref.item}`,
  );
  return [...left, bound?.repo ?? ""].some((id) =>
    workRepositoryContains(repositoryIds, ref.partition, id),
  );
}

/** Every value stated for a key, over all the entries. */
function gathered(
  entries: readonly (readonly [string, string | readonly string[]])[],
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, readonly string[]>();
  for (const [key, value] of entries)
    found.set(key, [...(found.get(key) ?? []), value].flat());
  return found;
}

function collectLapsedWork(
  db: Queries,
  work: Map<string, number>,
  targets: Map<string, number>,
  seq: number,
  sinceAtMs: number | undefined,
  nowMs: number | undefined,
): void {
  if (sinceAtMs === undefined || nowMs === undefined || nowMs <= sinceAtMs)
    return;
  const ended = lapsed(db, sinceAtMs, nowMs);
  for (const workId of ended.work) work.set(workId, seq);
  for (const target of ended.targets) {
    work.set(target, seq);
    targets.set(target, seq);
  }
}

function expandTargetOrders(
  db: Queries,
  work: Map<string, number>,
  targets: ReadonlyMap<string, number>,
  fallbackSerial: number,
): void {
  if (targets.size === 0) return;
  const held = db.all<{ work_id: string; target: string }>(
    sql`SELECT work_id, target FROM work_order
        WHERE p='work'
          AND target IN (SELECT value FROM json_each(${list(targets.keys())}))`,
  );
  for (const row of held) {
    const seq = targets.get(row.target) ?? fallbackSerial;
    work.set(row.work_id, Math.max(work.get(row.work_id) ?? 0, seq));
  }
}

export function feedOperations(
  db: Queries,
  keepDerived: KeepDerived,
  repairHostsChanged?: RepairHostsChanged,
) {
  const serialNow = () =>
    storedInteger(readPosition(db)?.serial ?? 0, "recovery serial");

  /** Whether every entry after a position is still there. */
  const reaches = (serial: number, current: number) =>
    serial <= current && serial >= current - FEED_DECISIONS;

  function entriesSince(serial: number): readonly FeedChange[] {
    return db
      .all<{ delta: string }>(
        sql`SELECT delta FROM stream_delta WHERE p='work' AND audience='viewer'
          AND stream_seq>${serial} ORDER BY stream_seq`,
      )
      .map(({ delta }) => parseStoredJson(delta) as unknown as FeedChange);
  }

  /** Where each of these items is now. An item that is gone has no place. */
  function placesOf(workIds: Iterable<string>): Map<string, string | null> {
    const refs = [...workIds]
      .map(sourceItemOf)
      .filter((ref) => ref !== undefined)
      .map(({ partition, item }) => [partition, item]);
    if (!refs.length) return new Map();
    const found = db.all<{
      partition: string;
      item: string;
      repo: string | null;
    }>(
      sql`SELECT p AS partition,item,repo FROM source_item WHERE (p,item) IN (
        SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]')
        FROM json_each(${JSON.stringify(refs)}))`,
    );
    return new Map(
      found.flatMap(({ repo, ...ref }) => {
        const workId = workIdOf(ref);
        return workId === undefined ? [] : [[workId, repo] as const];
      }),
    );
  }

  /** The decisions of these that changed work in the repositories. It walks
   * back from now, so each change counts for the repository its item was in
   * then, whenever the question is asked. */
  function admittedOf(
    entries: readonly {
      readonly serial: number;
      readonly change: FeedChange;
    }[],
    repositoryIds: readonly WorkRepository[],
  ): readonly number[] {
    // Only an entry of an earlier version leaves its orders to be looked up.
    const orders = gathered(
      ordersOn(
        db,
        new Set(
          entries.flatMap(({ change }) => (change.held ? [] : change.targets)),
        ),
      ).map(({ workId, target }) => [target, workId] as const),
    );
    const moves = new Map<string, boolean>();
    /** Whether hosts and rules of this scope decide a repair place that the
     * reader sees. */
    const movesPlace = (scope: string) => {
      const known =
        moves.get(scope) ??
        changedRepairPlaces(db, 0, 0, repositoryIds, undefined, [scope])
          .length > 0;
      moves.set(scope, known);
      return known;
    };
    const named = entries.map(({ serial, change }) => ({
      serial,
      change,
      workIds: [
        ...change.items,
        ...(change.waiting ?? []),
        ...(change.rounds ?? []),
        ...change.work,
        ...change.targets,
        ...(change.held ??
          change.targets.flatMap((target) => orders.get(target) ?? [])),
      ],
    }));
    const places = placesOf(new Set(named.flatMap(({ workIds }) => workIds)));
    const admits = (workId: string, repositoryId: string | null | undefined) =>
      repositoryId != null &&
      workRepositoryMatches(repositoryIds, workId, repositoryId);
    const found: number[] = [];
    for (const { serial, change, workIds } of named.reverse()) {
      const scopes = [
        ...(change.hostGrantScopes ?? []),
        ...(change.providerPolicyScopes ?? []),
        ...(change.hostRouteScopes ?? []),
      ];
      const left = Object.entries(change.left);
      if (
        workIds.some((workId) => admits(workId, places.get(workId))) ||
        left.some(([workId, repositoryId]) => admits(workId, repositoryId)) ||
        scopes.some(movesPlace)
      )
        found.push(serial);
      for (const [workId, repositoryId] of left)
        places.set(workId, repositoryId);
    }
    return found.reverse();
  }

  function* collect(
    since: FeedPosition,
    nowMs: number,
    repositoryIds: readonly WorkRepository[],
    includeRounds: boolean,
  ) {
    const entries = entriesSince(since.serial);
    const ended = lapsed(db, since.atMs, nowMs, repositoryIds);
    const repairPlaces = changedRepairPlaces(
      db,
      since.atMs,
      nowMs,
      repositoryIds,
      repairHostsChanged?.(since.atMs, nowMs),
      entries.flatMap(
        ({
          hostGrantScopes = [],
          providerPolicyScopes = [],
          hostRouteScopes = [],
        }) => [...hostGrantScopes, ...providerPolicyScopes, ...hostRouteScopes],
      ),
    );
    const targets = new Set([
      ...entries.flatMap((entry) => entry.targets),
      ...ended.targets,
    ]);
    const held = targets.size
      ? db.all<{ id: string }>(
          sql`SELECT work_id AS id FROM work_order WHERE p='work'
            AND target IN (SELECT value FROM json_each(${list(targets)}))`,
        )
      : [];
    const items = new Set(entries.flatMap((entry) => entry.items));
    const waiting = entries.flatMap(({ waiting = [], rounds = [] }) =>
      includeRounds ? [...waiting, ...rounds] : waiting,
    );
    const orders = entries.flatMap((entry) => entry.work);
    const ordinary =
      items.size +
      orders.length +
      targets.size +
      ended.work.length +
      repairPlaces.length;
    for (const workId of waiting) items.add(workId);
    const left = gathered(
      entries.flatMap((entry) => Object.entries(entry.left)),
    );
    const unlinked = gathered(
      entries.flatMap((entry) => Object.entries(entry.unlinked)),
    );
    const linked: string[] = [];
    for (const workId of items) {
      yield;
      if (shows(db, workId, left.get(workId) ?? [], repositoryIds))
        linked.push(...linkedIds(db, workId), ...(unlinked.get(workId) ?? []));
    }
    const work = new Map(
      [
        ...items,
        ...linked,
        ...orders,
        ...targets,
        ...ended.work,
        ...repairPlaces,
        ...held.map(({ id }) => id),
      ].map((workId) => [workId, left.get(workId) ?? []]),
    );
    return { work, canWait: waiting.length > 0 && ordinary === 0 };
  }

  function* changesAt(
    since: FeedPosition,
    nowMs: number,
    repositoryIds: readonly WorkRepository[],
    includeRounds = false,
  ): Generator<void, FeedChanges | undefined> {
    const serial = serialNow();
    if (!reaches(since.serial, serial)) return undefined;
    return {
      position: { ...since, serial, atMs: Math.max(since.atMs, nowMs) },
      ...(yield* collect(since, nowMs, repositoryIds, includeRounds)),
    };
  }

  return {
    feedPurgeChanged: (
      position: FeedPosition,
      repositoryIds: readonly string[],
    ) =>
      readQuery(
        () => position.purgeStamp !== measurementPurgeStamp(db, repositoryIds),
      ),

    feedPosition: (
      atMs: number,
      repositoryIds: readonly string[] = [],
    ): FeedPosition =>
      readQuery(() => {
        const purgeStamp = measurementPurgeStamp(db, repositoryIds);
        return {
          serial: serialNow(),
          atMs,
          ...(purgeStamp ? { purgeStamp } : {}),
        };
      }),

    /** The decisions after a serial that changed work in these repositories,
     * in order, and the last serial looked at. Undefined when the feed no
     * longer reaches back to it. */
    feedAdmittedSince: (
      since: number,
      repositoryIds: readonly WorkRepository[],
    ):
      | { readonly serial: number; readonly admitted: readonly number[] }
      | undefined =>
      readQuery(() => {
        const serial = serialNow();
        if (!reaches(since, serial)) return undefined;
        if (serial === since) return { serial, admitted: [] };
        const entries = db
          .all<{ serial: bigint; delta: string }>(
            sql`SELECT stream_seq AS serial,delta FROM stream_delta
              WHERE p='work' AND audience='viewer' AND stream_seq>${since}
              ORDER BY stream_seq`,
          )
          .map(({ serial: at, delta }) => ({
            serial: storedInteger(at, "feed serial"),
            change: parseStoredJson(delta) as unknown as FeedChange,
          }));
        return { serial, admitted: admittedOf(entries, repositoryIds) };
      }),

    /** The work that changed since a position, for a reader of these
     * repositories. It may name work of others, which the reader must drop.
     * Undefined when the feed no longer reaches back to the position and the
     * reader needs a new snapshot. */
    feedChanges(
      since: FeedPosition,
      nowMs: number,
      repositoryIds: readonly WorkRepository[],
      includeRounds = false,
    ): FeedChanges | undefined {
      return readQuery(() => {
        const scan = changesAt(since, nowMs, repositoryIds, includeRounds);
        for (let next = scan.next(); ; next = scan.next())
          if (next.done) return next.value;
      });
    },

    async feedChangesInSlices(
      turn: () => Promise<void>,
      ...args: Parameters<typeof changesAt>
    ) {
      const scan = changesAt(...args);
      for (let next = scan.next(); ; next = scan.next()) {
        if (next.done) return next.value;
        await turn();
      }
    },

    /** Whether something these repositories showed at a position was deleted
     * or moved away since, or nothing can tell, so that no row read at the
     * position may still be sent. */
    workLeftSince: (
      serial: number,
      repositoryIds: readonly WorkRepository[],
    ): boolean =>
      readQuery(
        () =>
          !reaches(serial, serialNow()) ||
          entriesSince(serial).some(({ left }) =>
            Object.entries(left).some(([workId, id]) =>
              workRepositoryMatches(repositoryIds, workId, id),
            ),
          ),
      ),

    /** Copy the rows of a snapshot for its later pages. `build` runs when no
     * decision can come between it and the copy. Gives the snapshot's number,
     * which no other has. */
    keepSnapshot(
      key: SnapshotKey,
      nowMs: number,
      build: () => SnapshotContent | undefined,
    ) {
      return keepDerived((tx) => {
        const content = build();
        if (!content) return undefined;
        const {
          position,
          repositoryIds,
          rows,
          inboxStamp,
          inbox,
          inboxTruncated,
        } = content;
        tx.run(
          sql`DELETE FROM query_snapshot WHERE p='work' AND valid_until<=${nowMs}`,
        );
        tx.run(sql`DELETE FROM query_snapshot WHERE p='work' AND watermark IN (
          SELECT watermark FROM query_snapshot WHERE p='work' AND principal=${key.principalId}
          ORDER BY watermark DESC LIMIT -1 OFFSET ${SNAPSHOTS_PER_VIEWER - 1})`);
        const last = first<{ watermark: bigint | null }>(
          tx,
          sql`SELECT MAX(watermark) AS watermark FROM query_snapshot WHERE p='work'`,
        );
        const watermark = Math.max(
          nowMs,
          storedInteger(last?.watermark ?? 0, "snapshot watermark") + 1,
        );
        const headerBody = JSON.stringify({
          ...position,
          repositoryIds,
          ...(inboxStamp !== undefined ? { inboxStamp } : {}),
          ...(inbox !== undefined ? { inbox } : {}),
          ...(inboxTruncated !== undefined ? { inboxTruncated } : {}),
        });
        tx.run(sql`INSERT INTO query_snapshot (p,principal,grant_rev,scope_digest,audience,
            operation,query_digest,watermark,stream_heads,valid_until)
          VALUES ('work',${key.principalId},${key.grantRevision},${key.scopeDigest},${key.audience},
            'viewer.snapshot',${key.queryDigest},${watermark},${headerBody},${nowMs + SNAPSHOT_LIFETIME_MS})`);
        tx.run(sql`INSERT INTO query_row (p,watermark,sort_tuple,stable_id,body)
          SELECT 'work',${watermark},json_extract(value,'$.sort'),
            json_extract(value,'$.workId'),json_extract(value,'$.body')
          FROM json_each(${JSON.stringify(rows)})`);
        return watermark;
      });
    },

    /** One page of a kept snapshot, or undefined once it is not there for this
     * viewer and query any more. */
    snapshotPage(
      key: SnapshotKey,
      watermark: number,
      after: Pick<SnapshotRow, "sort" | "workId">,
      limit: number,
      nowMs: number,
    ): SnapshotPage | undefined {
      return readQuery(() => {
        const header = first<{ stream_heads: string; total: bigint }>(
          db,
          sql`SELECT stream_heads,(SELECT COUNT(*) FROM query_row AS r
              WHERE r.p='work' AND r.watermark=${watermark}) AS total
            FROM query_snapshot
            WHERE ${owned(key)} AND watermark=${watermark} AND valid_until>${nowMs}`,
        );
        if (!header) return undefined;
        const rows = db.all<{
          sort_tuple: string;
          stable_id: string;
          body: string;
        }>(
          sql`SELECT sort_tuple,stable_id,body FROM query_row
            WHERE p='work' AND watermark=${watermark}
              AND (sort_tuple,stable_id)>(${after.sort},${after.workId})
            ORDER BY sort_tuple,stable_id LIMIT ${limit}`,
        );
        const { position, inboxStamp, inbox, inboxTruncated } = storedHeader(
          header.stream_heads,
        );
        return {
          rows: rows.map(({ sort_tuple, stable_id, body }) => ({
            sort: sort_tuple,
            workId: stable_id,
            body,
          })),
          total: storedInteger(header.total, "snapshot row count"),
          position,
          ...(inboxStamp !== undefined ? { inboxStamp } : {}),
          ...(inbox !== undefined ? { inbox } : {}),
          ...(inboxTruncated !== undefined ? { inboxTruncated } : {}),
        };
      });
    },

    /** Work with an outside effect whose outcome waits for a person. */
    escalatedWork: (): readonly string[] =>
      readQuery(() =>
        db
          .all<{ work_id: string }>(
            sql`SELECT work_id FROM effect WHERE p='work' AND status='escalated'`,
          )
          .map(({ work_id }) => work_id),
      ),

    /** Escalated effect reservations for one work item, using the work-item index
     * prefix. The `+` keeps SQLite from walking every effect of the partition
     * to save this sort. */
    escalatedEffectsOf: (workId: string): readonly string[] =>
      readQuery(() =>
        db
          .all<{ reservation: string }>(
            sql`SELECT reservation FROM effect
                WHERE p='work' AND work_id=${workId} AND status='escalated'
                ORDER BY +reservation`,
          )
          .map(({ reservation }) => reservation),
      ),

    /** Stored merge wish for one pull request (primary-key O(1) lookup). */
    mergeWishOf: (pullId: string): StoredMergeWish | undefined =>
      readQuery(() => readMergeWish(db, pullId)),

    /** Whether a pull request currently has a live merge wish that the Hub is
     * carrying out (`waiting`, `checking`, `sending`, or `verifying`). */
    hasLiveMergeWish: (
      pullId: string,
      item: SourceItemView,
      nowMs: number,
    ): boolean =>
      readQuery(() => {
        const stored = readMergeWish(db, pullId);
        if (!stored) return false;
        const epoch = storedInteger(
          readPosition(db)?.epoch ?? 0,
          "recovery epoch",
        );
        const { stage } = liveMergeWish(db, stored, item, { epoch, nowMs });
        return (
          stage === "waiting" ||
          stage === "checking" ||
          stage === "sending" ||
          stage === "verifying"
        );
      }),

    /** Unacknowledged merge wishes whose outcome needs a person. */
    needsPersonMergeWishes: (): readonly StoredMergeWish[] =>
      readQuery(() =>
        db
          .all<{ body: string }>(
            sql`SELECT body FROM merge_wish
                WHERE p='work'
                  AND json_extract(body,'$.wish.stage')='needs-person'
                  AND json_extract(body,'$.send.acknowledged') IS NULL
                ORDER BY pull_id`,
          )
          .map((row) => readMergeWishRow(row))
          .filter((wish): wish is StoredMergeWish => wish !== undefined),
      ),

    dashboardUnfinishedWork: (
      repositoryIds: readonly WorkRepository[],
      nowMs: number,
      previousManagedPulls?: ReturnType<typeof managedPullRoster>,
    ) =>
      readQuery(() =>
        dashboardUnfinishedWork(db, repositoryIds, nowMs, previousManagedPulls),
      ),

    /** Reuse stored decisions only across reads of existing issues. A missing
     * journal window or any decision forces a read. */
    dashboardIssueReads: (serial: number) =>
      readQuery(() => {
        if (!reaches(serial, serialNow())) return undefined;
        const entries = entriesSince(serial);
        if (!entries.every(({ onlyIssueReads }) => onlyIssueReads))
          return undefined;
        return {
          items: entries.flatMap(({ items }) => items),
          sameWorkGroups: entries.every(({ sameWorkGroups }) => sameWorkGroups),
        };
      }),

    dashboardDeadline: (nowMs: number) =>
      readQuery(() => dashboardDeadline(db, nowMs)),

    /** Candidate work IDs within `repositoryIds` that may produce an Inbox
     * item, without scanning idle backlog issues or unrelated repositories. */
    inboxCandidateWorkIds: (
      repositoryIds: readonly WorkRepository[],
      nowMs: number,
      followupInbox?: readonly string[],
    ): readonly string[] =>
      readQuery(() => {
        if (repositoryIds.length === 0) return [];
        // Past damage, an offer that can't be read counts as what keeps its
        // pull request in sight.
        const isFollowup = (unread: boolean) =>
          pastDamage(db)
            ? sql`CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.followup') IS NOT NULL ELSE ${sql.raw(unread ? "TRUE" : "FALSE")} END`
            : sql`json_extract(${offerPayloadOf(sql`a.work_id`)},'$.followup') IS NOT NULL`;
        const inRepos = (
          workIds: readonly string[],
          openIssueOnly = false,
        ): string[] => {
          const pairs = workIds
            .map((id) => sourceItemOf(id))
            .filter((ref) => ref !== undefined)
            .map(({ partition, item }) => [partition, item]);
          if (pairs.length === 0) return [];
          const openFilter = openIssueOnly
            ? sql`AND i.source_kind='issue' AND i.closed_ms IS NULL AND i.source_state IS NOT 'closed' AND (i.workflow IS NULL OR i.workflow NOT IN ('done','cancelled'))`
            : sql``;
          return db
            .all<{ partition: string; item: string }>(
              sql`SELECT i.p AS partition, i.item FROM source_item AS i
                  WHERE ${within(repositoryIds)} ${openFilter}
                    AND (i.p, i.item) IN (
                      SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]')
                      FROM json_each(${JSON.stringify(pairs)})
                    )`,
            )
            .map(workIdOf)
            .filter((id): id is string => id !== undefined);
        };
        // A pull needs readiness, review, a repair attempt or a settlement
        // before it makes a card. Pending approvals and explicit holds are
        // collected separately below.
        const pullId = sql`'pull:' || json_extract(substr(i.p,6),'$[0]') ||
          ':' || json_extract(substr(i.p,6),'$[1]') || ':' || json_extract(i.item,'$[1]')`;
        const openPulls = db
          .all<{ partition: string; item: string }>(
            sql`SELECT i.p AS partition,i.item FROM source_item AS i
                WHERE i.p>='repo:' AND i.p<'repo;' AND i.source_kind='pull'
                  AND i.closed_ms IS NULL AND i.source_state IS NOT 'closed' AND i.source_state IS NOT 'merged'
                  AND ${within(repositoryIds)}
                  AND (i.readiness_expires IS NOT NULL OR i.forge_decision='changes-requested'
                    OR EXISTS (SELECT 1 FROM event_record e WHERE e.p=i.p AND e.entity=i.item
                      AND e.family IN ('pull-readiness','pull-settlement','readiness-attempt'))
                    OR EXISTS (SELECT 1 FROM attempt a WHERE a.p='work' AND a.work_id=${pullId})
                    OR EXISTS (SELECT 1 FROM partition_head h CROSS JOIN event_record e
                      WHERE h.p>='repo:' AND h.p<'repo;' AND e.p=h.p
                        AND e.family='pull-takeover' AND e.binding=${pullId}))`,
          )
          .map(workIdOf)
          .filter((id): id is string => id !== undefined);
        const waiting = inRepos(
          db
            .all<{ work_id: string }>(
              sql`SELECT DISTINCT work_id FROM (${resultsOwedByHosts}) AS owed
                  WHERE expires_ms>${nowMs} OR expires_ms<=${nowMs - RESULT_AWAY_MS}`,
            )
            .map(({ work_id }) => work_id),
        );
        const failedFollowups =
          followupInbox ??
          inRepos(
            db
              .all<{ work_id: string }>(
                sql`SELECT a.work_id
                  FROM attempt AS a
                  JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
                  JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
                  WHERE a.p='work' AND a.work_id LIKE 'pull:%'
                    AND ${isFollowup(true)}
                  GROUP BY a.work_id
                  HAVING SUM(CASE WHEN a.terminal='completed' OR a.terminal IS NULL THEN 1 ELSE 0 END)=0
                     AND SUM(CASE WHEN a.terminal IS NOT NULL AND a.terminal<>'released:tracker-rate-limited' THEN 1 ELSE 0 END)>=3`,
              )
              .map(({ work_id }) => work_id),
          );
        const exhausted = inRepos(
          db
            .all<{ work_id: string }>(
              sql`SELECT work_id FROM work_order
                  WHERE p='work' AND remaining=0 AND work_id LIKE 'issue:%'`,
            )
            .map(({ work_id }) => work_id),
          true,
        );
        const questions = db
          .all<{ work_id: string }>(
            sql`SELECT target AS work_id FROM control_request
                WHERE p='work' AND actor='hub' AND request_id LIKE 'question:%' AND disposition IS NULL`,
          )
          .map(({ work_id }) => work_id);
        // The follow-up of a merge asks about work that is closed.
        const asked = [
          ...inRepos(questions, true),
          ...inRepos(questions.filter((id) => id.startsWith("pull:"))),
        ];
        const takenMerged = followupInbox
          ? []
          : db
              .all<{ partition: string; item: string }>(
                sql`SELECT DISTINCT e.p AS partition, e.entity AS item
                FROM event_record AS e
                JOIN source_item AS i ON i.p=e.p AND i.item=e.entity
                WHERE e.p>='repo:' AND e.p<'repo;' AND e.family='pull-takeover'
                  AND ${within(repositoryIds)}
                  AND EXISTS (
                    SELECT 1 FROM event_record AS s
                    WHERE s.p=e.p AND s.family='pull-settlement' AND s.entity=e.entity
                      AND json_extract(s.body,'$.outcome')='merged'
                  )`,
              )
              .map(workIdOf)
              .filter((id): id is string => id !== undefined);
        const completedTaken = takenMerged.length
          ? new Set(
              db
                .all<{ work_id: string }>(
                  sql`SELECT DISTINCT a.work_id
                      FROM attempt AS a
                      JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
                      JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
                      WHERE a.p='work' AND a.terminal='completed'
                        AND ${isFollowup(false)}
                        AND a.work_id IN (SELECT value FROM json_each(${list(takenMerged)}))`,
                )
                .map(({ work_id }) => work_id),
            )
          : new Set<string>();
        const heldControls = inRepos(
          db
            .all<{ target: string }>(
              sql`SELECT DISTINCT target FROM control_request
                  WHERE p='work' AND action='hold' AND ${controlInForce(nowMs)}
                    AND ((actor='hub' AND request_id LIKE 'refused:%')
                      OR (actor<>'hub' AND target LIKE 'pull:%'))`,
            )
            .map(({ target }) => target),
        );
        const unproven = db
          .all<{ partition: string; item: string }>(
            sql`SELECT i.p AS partition,i.item FROM partition_head AS h
              CROSS JOIN event_record AS e ON e.p=h.p AND e.family=${AWAITED_ISSUE}
              JOIN source_item AS i ON i.p=e.p AND i.item=e.entity
              WHERE h.p>='repo:' AND h.p<'repo;'
                AND json_extract(e.body,'$.againAtMs') IS NULL AND ${within(repositoryIds)}`,
          )
          .flatMap((ref) => workIdOf(ref) ?? []);
        const takenPending = takenMerged.filter(
          (id) => !completedTaken.has(id),
        );
        return [
          ...new Set([
            ...openPulls,
            ...waiting,
            ...failedFollowups,
            ...exhausted,
            ...heldControls,
            ...asked,
            ...takenPending,
            ...unproven,
          ]),
        ];
      }),

    /** Incrementally changed work IDs from `stream_delta` after `afterSerial`
     * without scanning all items. Expands control targets via `work_order.target`
     * and includes controls that lapsed between `sinceAtMs` and `nowMs`. Returns
     * `undefined` if `afterSerial` fell behind the retained delta window. */
    changedWorkSince: (
      afterSerial: number,
      limit: number,
      sinceAtMs?: number,
      nowMs?: number,
    ):
      | {
          readonly serial: number;
          readonly work: ReadonlyMap<string, number>;
          readonly truncated: boolean;
          /** The part of `work` that changed because a time passed. No
           * decision recorded what it shows. */
          readonly lapsed: ReadonlySet<string>;
        }
      | undefined =>
      readQuery(() => {
        const current = serialNow();
        if (!reaches(afterSerial, current)) return undefined;
        const rows = db.all<{ stream_seq: bigint; delta: string }>(
          sql`SELECT stream_seq, delta FROM stream_delta
              WHERE p='work' AND audience='viewer' AND stream_seq>${afterSerial}
              ORDER BY stream_seq LIMIT ${limit + 1}`,
        );
        const truncated = rows.length > limit;
        const slice = truncated ? rows.slice(0, limit) : rows;
        const work = new Map<string, number>();
        const targets = new Map<string, number>();
        let lastSerial = afterSerial;
        for (const row of slice) {
          const seq = storedInteger(row.stream_seq, "stream_delta.stream_seq");
          lastSerial = Math.max(lastSerial, seq);
          const change = parseStoredJson(row.delta) as unknown as FeedChange;
          for (const workId of [
            ...change.items,
            ...(change.waiting ?? []),
            ...change.work,
          ])
            work.set(workId, seq);
          for (const target of change.targets) {
            work.set(target, seq);
            targets.set(target, seq);
          }
        }
        const ended = new Map<string, number>();
        const endedTargets = new Map<string, number>();
        const now = Math.max(lastSerial, current);
        collectLapsedWork(db, ended, endedTargets, now, sinceAtMs, nowMs);
        expandTargetOrders(db, ended, endedTargets, now);
        expandTargetOrders(db, work, targets, lastSerial);
        for (const [workId, seq] of ended) work.set(workId, seq);
        return {
          serial: truncated ? lastSerial : current,
          work,
          truncated,
          lapsed: new Set(ended.keys()),
        };
      }),
  };
}
