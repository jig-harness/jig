// Scope: `viewer.snapshot` and `viewer.changes` over the recovered storage. Work
// and Merge are one set of rows, read at one position, so a change reaches both
// in one batch. Every reply is built within the viewer's repositories, and a
// cursor serves only the viewer, the grant and the query that it was made for.
import type {
  ViewerBatchReply,
  ViewerChangesRequest,
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerSnapshotReply,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import {
  type CursorOwner as Owner,
  ownerOf as cursorOwner,
  sameGrant,
  sameViewer,
  viewerCursors,
} from "./cursor.ts";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import {
  type FeedPosition,
  type RecoveredHubStorage,
  SNAPSHOT_LIFETIME_MS,
  type SnapshotRow,
} from "../../storage/index.ts";
import { trackerKeyStamp } from "../../storage/work-repositories.ts";
import { dashboardRosters } from "./dashboard-roster.ts";
import { dashboardState } from "./dashboard-state.ts";
import { heldFeedBatches, resultOf, splitBatch } from "./feed-batch.ts";
import {
  createFirstHealth,
  healthReader,
  type HealthSources,
  healthStampOf,
  watchesHealth,
  watchesInbox,
} from "./feed-health.ts";
import {
  feedDelta,
  type FeedAccess,
  type FeedRead,
  type FeedQuery as Query,
  MAX_CHANGES,
  type PreparedChanges,
  type PrepareOptions,
  queryOf,
  readChangesInSlices,
} from "./feed-read-slices.ts";
import type { FeedCursor, PageCursor } from "./feed-cursors.ts";
import { createHostCapacity, type FleetOptions } from "./host-capacity.ts";
import { iconsDigest } from "./icon-budget.ts";
import {
  iconReader,
  nextPage,
  pageIcons,
  resolvePageInbox,
  snapshotKey,
  snapshotPageRows,
} from "./feed-page-parts.ts";
import {
  createInboxItems,
  type InboxSnapshot,
  inboxStampOf,
  type InboxStorage,
  withInboxTruncation,
} from "./inbox-items.ts";
import { createSeenInbox, type InboxDiff } from "./seen-inbox.ts";
import {
  type PartBefore,
  type PartCursor,
  type PartStart,
  partCursor,
  readPart,
  shownIds,
} from "./snapshot-parts.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";
import {
  confirmActiveSnapshot,
  keepWorkSnapshot,
  persistWorkSnapshot,
  queueWorkSnapshots,
  readWorkSnapshot,
  snapshotRows,
  storedRows,
  workSnapshotChanged,
} from "./work-snapshot.ts";
import { withReviewRounds } from "../../viewer/work-rounds.ts";

type Unstamped<T> = Omit<
  T,
  "grantRevision" | "grantExpiresAtMs" | "scopeDigest" | "serverTimeMs"
>;
export type Snapshot = Unstamped<ViewerSnapshotReply["payload"]> & {
  readonly currentActiveWork?: true;
};
export type Batch = Unstamped<ViewerBatchReply["payload"]>;
type ResetReason = NonNullable<Batch["scopeInvalidation"]>["reason"];

export interface RecoveredFeedOptions extends HealthSources {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "listedItem"
    | "workItem"
    | "isWorkIn"
    | "openWorkItems"
    | "listedLinks"
    | "readViewer"
    | "feedPosition"
    | "feedPurgeChanged"
    | "feedChanges"
    | "workLeftSince"
    | "keepSnapshot"
    | "snapshotWork"
    | "snapshotPage"
    | "escalatedWork"
    | "quarantine"
    | "accountReports"
    | "pendingOfferHosts"
    | "enrollments"
    | "evaluatedCapacityWaits"
    | "rowRounds"
    | "rowRoundsVisibility"
  > &
    FleetOptions["storage"] &
    InboxStorage;
  readonly repositories: readonly BoundRepository[];
  /** A secret of this Hub instance for nothing but these cursors. */
  readonly cursorKey: Uint8Array;
  /** A restore raises it, which ends every cursor made before. */
  readonly recoveryEpoch: number;
  readonly now: () => number;
  readonly pickupLabels?: readonly string[];
  readonly repoIcons?: (
    repositories: readonly BoundRepository[],
  ) => Readonly<Record<string, string>>;
  /** Rows of one part of a snapshot, when not as many as a Hub reads. */
  readonly partRows?: number;
}

const PAGE = 50;
/** Rows the Hub reads and keeps at once. A longer snapshot comes in parts. */
export const MAX_ROWS = 10_000;

type ReadInbox = (
  access: ViewerAccess,
  query: Query,
  nowMs: number,
) => InboxSnapshot;
export function createRecoveredFeed({
  storage,
  repositories,
  cursorKey,
  recoveryEpoch,
  now,
  budgetHealth,
  sourceHealth,
  repoIcons,
  pickupLabels = [],
  partRows = MAX_ROWS,
}: RecoveredFeedOptions) {
  const { given, visible, scope, rowOf } = workRows({ storage, repositories });
  const inboxSource = createInboxItems({ storage, repositories });
  const cursors = viewerCursors(cursorKey);
  const held = heldFeedBatches(now, (serial, access) =>
    storage.workLeftSince(serial, scope(access)),
  );
  const seenInbox = createSeenInbox();
  const rosters = dashboardRosters();
  /** The running work that came first in each snapshot in parts. */
  const fronts = dashboardRosters();
  const dashboard = dashboardState(repositories, pickupLabels, recoveryEpoch);
  const copySnapshot = queueWorkSnapshots();
  const firstHealth = createFirstHealth(now);
  const fleet = createHostCapacity({
    storage,
    repositories,
    cursorKey,
    recoveryEpoch,
    now,
  });

  const health = healthReader({
    storage,
    given,
    scope,
    now,
    fleet,
    budgetHealth,
    sourceHealth,
  });
  const iconsOf = iconReader(repositories, visible, repoIcons);

  function inboxFor(
    access: ViewerAccess,
    query: Query,
    nowMs: number,
  ): InboxSnapshot {
    return watchesInbox(query.views)
      ? inboxSource.items(access, scoped(access, query), nowMs)
      : { items: [], truncated: false };
  }

  const ownerOf = (access: ViewerAccess) => cursorOwner(access, recoveryEpoch);

  const scoped = (access: ViewerAccess, { repoId }: Query) =>
    scope(access, repoId === null ? undefined : [repoId]);

  const trackersOf = (access: ViewerAccess, query: Query) =>
    query.views.includes("work")
      ? trackerKeyStamp(scoped(access, query))
      : undefined;

  const workSnapshotKey = (
    access: ViewerAccess,
    query: Query,
    rounds?: boolean,
  ) => snapshotKey(access, query, rounds, trackersOf(access, query));

  function opened<T>(purpose: string, sent: string): T | undefined {
    const found = cursors.open(purpose, sent);
    return found.ok ? (found.value as T) : undefined;
  }

  const feedCursor = (content: FeedCursor) =>
    cursors.seal("viewer.changes", content);

  /** Every row of a query, at one position. Nothing is decided in between,
   * because the read does not wait for anything. */
  function snapshotContext(access: ViewerAccess, query: Query, nowMs: number) {
    const position = storage.feedPosition(nowMs, visible(access));
    const inbox = inboxFor(access, query, nowMs);
    const inboxStamp = watchesInbox(query.views)
      ? inboxStampOf(inbox.items)
      : undefined;
    if (inboxStamp !== undefined) seenInbox.remember(inboxStamp, inbox.items);
    const inboxMeta =
      inboxStamp !== undefined
        ? {
            inboxStamp,
            inbox: inbox.items,
            inboxTruncated: inbox.truncated,
          }
        : {};
    return { position, ...inboxMeta };
  }

  function build(access: ViewerAccess, query: Query) {
    const nowMs = now();
    const context = snapshotContext(access, query, nowMs);
    // Health and the Inbox have no rows, and Health is asked for often.
    if (!query.views.some((view) => view === "work" || view === "merge"))
      return { ...context, rows: [] };
    const found = storage.openWorkItems(
      scoped(access, query),
      MAX_ROWS,
      undefined,
      undefined,
      {
        linkedRepositories: scope(access),
        rejectOverflow: true,
      },
    );
    if (found.total > MAX_ROWS) return undefined;
    return {
      ...context,
      rows: snapshotRows(found, access, query, nowMs, rowOf),
    };
  }

  function page(
    access: ViewerAccess,
    query: Query,
    limit: number,
    watermark: number,
    found: {
      readonly rows: readonly SnapshotRow[];
      readonly total: number;
      readonly position: FeedPosition;
      readonly inboxStamp?: string;
      readonly inbox?: readonly ViewerInboxItem[];
      readonly inboxTruncated?: boolean;
      readonly roster?: string | undefined;
      readonly part?: PartCursor | undefined;
    },
    includeIcons: boolean,
    allowIcons: boolean,
    initialHealth?: ViewerHealthSummary,
    includeRounds = false,
  ): ViewerResult<Snapshot> {
    const rows = found.rows.slice(0, limit);
    const pageRows = snapshotPageRows(
      storage,
      repositories,
      access,
      rows,
      includeRounds,
    );
    const resolved = resolvePageInbox(seenInbox, query, found, includeIcons);
    if (!resolved || !pageRows)
      return refuse("cursor-invalid", "No such page of this snapshot is kept.");
    const owner = ownerOf(access);
    const { watermark: streamSeq, position } = found.part?.root ?? {
      watermark,
      position: found.position,
    };
    const { inboxStamp } = resolved;
    const summary =
      initialHealth ?? health(access, query, found.inboxTruncated);
    // A later part may be read when Health has changed since the first page.
    const healthStamp = found.part?.root?.healthStamp ?? healthStampOf(summary);
    const part = found.part && {
      ...found.part,
      root: { watermark: streamSeq, position, inboxStamp, healthStamp },
    };
    // The next part needs the members, whatever other readers store meanwhile.
    if (part && found.roster) rosters.get(found.roster);
    const next = nextPage(
      { owner, watermark, roster: found.roster },
      rows.at(-1),
      found.rows.length > limit,
      part,
      found.total,
    );
    const base = {
      page: {
        limit,
        hasMore: next !== undefined,
        nextCursor: next ? cursors.seal("viewer.snapshot", next) : null,
        watermarkRevision: streamSeq,
        totalEstimate: found.total + (part ? part.earlier + part.remaining : 0),
      },
      streamSeq,
      rows: pageRows,
      inbox: [...resolved.inbox],
      health: summary,
    };
    const { shownIcons, cursorIcons } = pageIcons(
      iconsOf(access, query, allowIcons),
      base,
      includeIcons,
    );
    return succeed({
      // Every page names the place the first one was read at, so following the
      // feed from it misses nothing that changed between the pages.
      cursor: feedCursor({
        owner,
        query,
        position,
        streamSeq,
        roster: found.roster,
        healthStamp,
        trackerStamp: trackersOf(access, query),
        iconDigest: iconsDigest(cursorIcons),
        ...(inboxStamp !== undefined ? { inboxStamp } : {}),
      }),
      ...base,
      ...(shownIcons ? { repoIcons: shownIcons } : {}),
    });
  }

  function keptPage(
    access: ViewerAccess,
    query: Query,
    limit: number,
    { watermark, sort, workId, roster, part }: Omit<PageCursor, "owner">,
    includeIcons: boolean,
    allowIcons: boolean,
    includeRounds = false,
  ): ViewerResult<Snapshot> | undefined {
    const found = storage.snapshotPage(
      workSnapshotKey(access, query, includeRounds),
      watermark,
      { sort, workId },
      limit + 1,
      now(),
    );
    if (
      includeRounds &&
      found &&
      storage.feedPurgeChanged(found.position, visible(access))
    )
      return refuse(
        "cursor-invalid",
        "The snapshot’s review measurements were purged.",
      );
    return (
      found &&
      page(
        access,
        query,
        limit,
        watermark,
        { ...found, roster, part },
        includeIcons,
        allowIcons,
        firstHealth.of(part?.root?.watermark ?? watermark),
        includeRounds,
      )
    );
  }

  function laterPage(
    access: ViewerAccess,
    query: Query,
    limit: number,
    pageCursor: string,
    allowIcons: boolean,
    includeRounds = false,
  ): ViewerResult<Snapshot> {
    const own = ownPage(access, query, pageCursor);
    if (!own.ok) return own;
    return (
      (own.value.ended
        ? undefined
        : keptPage(
            access,
            query,
            limit,
            own.value,
            false,
            allowIcons,
            includeRounds,
          )) ?? noPage()
    );
  }

  /** The page cursor, if this viewer was given it for such a query. */
  function ownPage(
    access: ViewerAccess,
    query: Query,
    pageCursor: string,
  ): ViewerResult<PageCursor> {
    const cursor = opened<PageCursor>("viewer.snapshot", pageCursor);
    const owner = ownerOf(access);
    if (!cursor || !sameViewer(cursor.owner, owner)) return noPage();
    if (!sameGrant(cursor.owner, owner))
      return refuse("grant-changed", "The grant changed between the pages.");
    return cursor.owner.epoch === owner.epoch &&
      Boolean(cursor.roster) === Boolean(query.activeWork)
      ? succeed(cursor)
      : noPage();
  }

  /** Whether a row read at this position may no longer be sent. */
  const leftSince = (position: FeedPosition, access: ViewerAccess) =>
    storage.feedPurgeChanged(position, visible(access)) ||
    storage.workLeftSince(position.serial, scope(access));

  /** Where the part after this page starts. It goes on from the position of
   * the first page, so it ends like a kept page once something left since. */
  function nextPart(
    access: ViewerAccess,
    query: Query,
    includeRounds: boolean,
    pageCursor: string | undefined,
  ): ViewerResult<PartBefore | undefined> {
    if (pageCursor === undefined) return succeed(undefined);
    const own = ownPage(access, query, pageCursor);
    if (!own.ok) return own;
    const { part, ended, roster } = own.value;
    const shown =
      part?.ahead === undefined ? new Set<string>() : fronts.get(part.ahead);
    const members = roster ? rosters.get(roster) : undefined;
    if (
      !ended ||
      !part?.root ||
      !shown ||
      (roster && !members) ||
      part.untilMs <= now() ||
      part.query !==
        workSnapshotKey(access, query, includeRounds).queryDigest ||
      leftSince(part.root.position, access)
    )
      return noPage();
    return succeed({ part, root: part.root, roster, shown, members });
  }

  const noPage = () =>
    refuse("cursor-invalid", "No such page of this snapshot is kept.");
  const tooMany = () => refuse("hub-busy", "The snapshot has too many rows.");

  /** The first page, or undefined when there are more and no copy has them. */
  function firstPage(
    access: ViewerAccess,
    query: Query,
    limit: number,
    watermark: number | undefined,
    allowIcons: boolean,
    includeRounds = false,
  ): ViewerResult<Snapshot> | undefined {
    if (watermark !== undefined)
      return keptPage(
        access,
        query,
        limit,
        {
          watermark,
          sort: "",
          workId: "",
        },
        true,
        allowIcons,
        includeRounds,
      );
    // `keep` reads every row itself. Work shows all that is counted here, so
    // more than a page of it needs no reading first.
    if (query.views.includes("work")) {
      const { total } = storage.openWorkItems(scoped(access, query), 0);
      if (total > MAX_ROWS) return tooMany();
      if (total > limit) return undefined;
    }
    const built = build(access, query);
    if (!built) return tooMany();
    if (built.rows.length > limit) return undefined;
    const rows = includeRounds
      ? withReviewRounds(storage, repositories, access, built.rows, true)
      : built.rows;
    return page(
      access,
      query,
      limit,
      built.position.atMs,
      { ...built, rows: storedRows(rows), total: rows.length },
      true,
      allowIcons,
      undefined,
      includeRounds,
    );
  }

  async function snapshotInSlices(
    payload: ViewerSnapshotRequest["payload"],
    access: ViewerAccess,
    allowIcons: boolean,
    signal: AbortSignal,
    renew: () => Promise<ViewerAccess>,
    activeWork?: boolean,
    workRounds = false,
  ): Promise<ViewerResult<Snapshot>> {
    const query = queryOf(payload, activeWork);
    const { limit = PAGE, pageCursor } = payload;
    const from = nextPart(access, query, workRounds, pageCursor);
    if (!from.ok) return from;
    const before = from.value;
    const key = workSnapshotKey(access, query, workRounds);
    // Sampled in the turn that pins the rows. Later decisions are for the feed.
    let sampled: ViewerHealthSummary | undefined;
    const read = (start?: PartStart) =>
      readWorkSnapshot(
        storage,
        repositories,
        query,
        access,
        scoped(access, query),
        visible(access),
        partRows,
        () => {
          sampled ??= health(access, query);
          return now();
        },
        signal,
        query.activeWork ? dashboard : undefined,
        workRounds,
        scope(access),
        start,
      );
    const { built, shown } = await readPart(read, before);
    const roster = query.activeWork
      ? (before?.roster ?? rosters.remember(shownIds(built)))
      : undefined;
    const left = (reader: ViewerAccess) =>
      key.queryDigest !==
        workSnapshotKey(reader, query, workRounds).queryDigest ||
      (before !== undefined && leftSince(before.root.position, reader));
    const part = partCursor(
      key.queryDigest,
      before,
      built.rest,
      shown,
      now() + SNAPSHOT_LIFETIME_MS,
      fronts.remember.bind(fronts),
    );
    const initialHealth = sampled && {
      ...sampled,
      degradedSources: withInboxTruncation(
        sampled.degradedSources,
        built.inboxTruncated,
      ),
    };
    if (built.rows.length <= limit) {
      const reader = await renew();
      if (!sameGrant(ownerOf(access), ownerOf(reader)))
        return refuse(
          "grant-changed",
          "The grant changed while the Hub read it.",
        );
      if (workSnapshotChanged(storage, built))
        return refuse("hub-busy", "The work changed while the Hub read it.");
      if (left(reader)) return noPage();
      const snapshot = page(
        reader,
        query,
        limit,
        built.position.atMs,
        { ...built, roster, part, total: built.rows.length },
        !before,
        allowIcons,
        initialHealth,
        workRounds,
      );
      return confirmActiveSnapshot(snapshot, query.activeWork && !part, () => {
        const atMs = now();
        return (
          atMs < (built.activeUntil ?? Number.POSITIVE_INFINITY) &&
          storage.feedPosition(atMs, built.repositoryIds).serial ===
            built.position.serial
        );
      });
    }
    const kept = await copySnapshot(() =>
      persistWorkSnapshot(storage, key, built, now()),
    );
    if (!kept.ok) return kept;
    firstHealth.remember(kept.value, initialHealth);
    const reader = await renew();
    // An item of an earlier part may have left before this part was read.
    if (left(reader)) return noPage();
    const firstOfPart = keptPage(
      reader,
      query,
      limit,
      { watermark: kept.value, roster, part, sort: "", workId: "" },
      !before,
      allowIcons,
      workRounds,
    );
    return (
      firstOfPart ??
      refuse("grant-changed", "The snapshot no longer belongs to this grant.")
    );
  }

  function reset(reason: ResetReason, streamSeq = 0): Batch {
    return {
      cursor: null,
      streamSeq: Math.max(now(), streamSeq + 1),
      reset: true,
      updates: [],
      removals: [],
      scopeInvalidation: { reason },
    };
  }

  const follows = (owner: Owner, access: ViewerAccess) => {
    const reader = ownerOf(access);
    return (
      sameViewer(owner, reader) &&
      sameGrant(owner, reader) &&
      owner.epoch === reader.epoch
    );
  };

  const stillFollows = (cursor: FeedCursor, access: ViewerAccess) =>
    follows(cursor.owner, access) &&
    cursor.trackerStamp === trackersOf(access, cursor.query);

  /** What a reader of this query is told since a position, or undefined when a
   * new snapshot has to take its place. */
  function read(
    query: Query,
    since: FeedPosition,
    access: FeedAccess,
  ): FeedRead | undefined {
    if (query.activeWork) return undefined;
    const nowMs = now();
    const repoScope = scope(access);
    const changes = storage.feedChanges(
      since,
      nowMs,
      repoScope,
      access.workRounds,
    );
    if (!changes) return undefined;
    const queryScope = scoped(access, query);
    const deltas = [...changes.work]
      .map((entry) =>
        feedDelta(
          storage.listedItem,
          rowOf,
          access,
          query,
          queryScope,
          entry,
          nowMs,
        ),
      )
      .filter((delta) => delta !== undefined);
    const { position, canWait } = changes;
    return deltas.length > MAX_CHANGES
      ? undefined
      : { nowMs, position, deltas, canWait };
  }

  /** What changed in the Inbox since the cursor, or undefined when only a new
   * snapshot can tell. */
  function inboxDiff(
    cursor: FeedCursor,
    access: FeedAccess,
    nowMs: number,
    readInbox: ReadInbox,
  ): (InboxDiff & { readonly truncated: boolean }) | undefined {
    if (!watchesInbox(cursor.query.views))
      return { stamp: undefined, truncated: false, updates: [], removals: [] };
    const { items, truncated } = readInbox(access, cursor.query, nowMs);
    const found = seenInbox.diff(
      cursor.inboxStamp,
      items,
      access.inboxReplaced === true,
    );
    return found && { ...found, truncated };
  }

  function changesFrom(
    cursor: FeedCursor,
    sent: string,
    access: FeedAccess,
    allowIcons: boolean,
    readInbox: ReadInbox,
    prepared?: PreparedChanges,
  ) {
    const { owner, query, streamSeq } = cursor;
    if (query.activeWork && !prepared)
      return reset("cursor-expired", streamSeq);
    const found = prepared
      ? prepared.found
      : read(query, cursor.position, access);
    if (!found) return reset("cursor-expired", streamSeq);
    const { nowMs, position, deltas } = found;
    const inbox = inboxDiff(
      cursor,
      access,
      nowMs,
      prepared?.inbox ? () => prepared.inbox as InboxSnapshot : readInbox,
    );
    if (!inbox) return reset("cursor-expired", streamSeq);
    const summary = health(access, query, inbox.truncated);
    const healthStamp = healthStampOf(summary);
    const healthDelta =
      watchesHealth(query.views) && healthStamp !== cursor.healthStamp
        ? summary
        : undefined;
    const icons = iconsOf(access, query, allowIcons);
    const nextIconDigest = iconsDigest(icons);
    const repoIconsDelta =
      cursor.iconDigest === nextIconDigest ? undefined : (icons ?? {});
    const roster = rosters.advance(found.roster, cursor.roster);
    const cursorAt = (seq: number) =>
      feedCursor({
        owner,
        query,
        position,
        streamSeq: seq,
        roster,
        healthStamp,
        trackerStamp: cursor.trackerStamp,
        iconDigest: nextIconDigest,
        ...(inbox.stamp !== undefined ? { inboxStamp: inbox.stamp } : {}),
      });
    if (
      !deltas.length &&
      !healthDelta &&
      repoIconsDelta === undefined &&
      !inbox.updates.length &&
      !inbox.removals.length &&
      !inbox.replaced
    )
      return {
        cursor: cursorAt(streamSeq),
        streamSeq,
        updates: [],
        removals: [],
      };
    const parts = splitBatch(
      deltas,
      Math.max(nowMs, streamSeq + 1),
      cursorAt,
      healthDelta,
      repoIconsDelta,
      inbox.updates,
      inbox.removals,
      inbox.replaced === true,
    );
    return held.first(parts, {
      cursor: sent,
      principalId: access.principalId,
      serial: position.serial,
      untilMs: nowMs + held.lifetimeMs,
    });
  }

  function metaChanged(
    cursor: FeedCursor,
    access: ViewerAccess,
    allowIcons: boolean,
    readInbox: ReadInbox,
  ): boolean {
    const inbox = watchesInbox(cursor.query.views)
      ? readInbox(access, cursor.query, now())
      : undefined;
    if (inbox && cursor.inboxStamp !== inboxStampOf(inbox.items)) return true;
    if (
      watchesHealth(cursor.query.views) &&
      cursor.healthStamp !==
        healthStampOf(health(access, cursor.query, inbox?.truncated ?? false))
    )
      return true;
    return (
      cursor.iconDigest !==
      iconsDigest(iconsOf(access, cursor.query, allowIcons))
    );
  }

  function prepareChanges(
    payload: ViewerChangesRequest["payload"],
    access: FeedAccess,
    signal: AbortSignal,
    options: PrepareOptions = {},
  ) {
    const cursor = opened<FeedCursor>("viewer.changes", payload.cursor);
    if (
      !cursor ||
      payload.batchId !== undefined ||
      !stillFollows(cursor, access) ||
      Boolean(cursor.query.activeWork) !==
        Boolean(access.activeWork && cursor.query.views.includes("work"))
    )
      return undefined;
    return readChangesInSlices({
      storage,
      now,
      repositories,
      repositoryIds: visible(access),
      linked: scope(access),
      scoped: scoped(access, cursor.query),
      query: cursor.query,
      ...(cursor.roster
        ? {
            dashboard: {
              read: dashboard,
              stamp: cursor.roster,
              previous: rosters.get(cursor.roster),
            },
          }
        : {}),
      access,
      owner: ownerOf(access),
      cursorPosition: cursor.position,
      options,
      signal,
    });
  }

  return {
    /** What a page samples of health in the turn that pins its rows. */
    health,
    hostCapacity: fleet.page,
    positionOf: (cursor: string | null) =>
      cursor && opened<FeedCursor>("viewer.changes", cursor)?.position,
    snapshotInSlices,
    prepareChanges,
    /** Whether the page after this cursor is the first of another part. */
    startsPart: (pageCursor: string) =>
      opened<PageCursor>("viewer.snapshot", pageCursor)?.ended === true,
    /** Read a snapshot page. Undefined asks the caller to keep the rows first. */
    snapshot(
      payload: ViewerSnapshotRequest["payload"],
      access: ViewerAccess,
      watermark?: number,
      allowIcons = true,
      activeWork = false,
      workRounds = false,
    ): ViewerResult<Snapshot> | undefined {
      const query = queryOf(payload, activeWork);
      const { limit = PAGE, pageCursor } = payload;
      return pageCursor === undefined
        ? firstPage(access, query, limit, watermark, allowIcons, workRounds)
        : laterPage(access, query, limit, pageCursor, allowIcons, workRounds);
    },

    /** Copy the rows of a snapshot that has more than one page. */
    keep(
      payload: ViewerSnapshotRequest["payload"],
      access: ViewerAccess,
    ): Promise<ViewerResult<number>> {
      const query = queryOf(payload);
      return copySnapshot(() => {
        const nowMs = now();
        return keepWorkSnapshot({
          storage,
          key: workSnapshotKey(access, query),
          content: {
            ...snapshotContext(access, query, nowMs),
            repositoryIds: visible(access),
          },
          within: scoped(access, query),
          linked: scope(access),
          maxRows: MAX_ROWS,
          now,
          rowsOf: (items, links) =>
            snapshotRows(
              { items, ...(links ? { links } : {}) },
              access,
              query,
              nowMs,
              rowOf,
            ),
        });
      });
    },

    /** Where a held poll looks on from while there is nothing to tell after
     * `since`, or undefined once `changes` has an answer. */
    quietSince(
      { cursor: sent, batchId }: ViewerChangesRequest["payload"],
      access: FeedAccess,
      since?: FeedPosition,
      allowIcons = true,
      readInbox = inboxFor,
      prepared?: PreparedChanges,
    ): FeedPosition | "can-wait" | undefined {
      const cursor = opened<FeedCursor>("viewer.changes", sent);
      if (
        !cursor ||
        batchId !== undefined ||
        !stillFollows(cursor, access) ||
        (cursor.query.activeWork && !prepared)
      )
        return undefined;
      if (storage.feedPurgeChanged(cursor.position, visible(access)))
        return undefined;
      const found = prepared
        ? prepared.found
        : read(cursor.query, since ?? cursor.position, access);
      if (prepared && !found) return undefined;
      if (found?.deltas.length && !found.canWait) return undefined;
      const inbox = prepared?.inbox;
      if (
        metaChanged(cursor, access, allowIcons, inbox ? () => inbox : readInbox)
      )
        return undefined;
      if (found?.deltas.length === 0) return found.position;
      return found?.canWait ? "can-wait" : undefined;
    },
    /** Read changes without waiting. An empty batch can advance the cursor. */
    changes(
      payload: ViewerChangesRequest["payload"],
      access: FeedAccess,
      allowIcons = true,
      readInbox = inboxFor,
      prepared?: PreparedChanges,
    ): ViewerResult<Batch> {
      const { cursor: sent, batchId, partIndex } = payload;
      if ((batchId === undefined) !== (partIndex === undefined))
        return refuse("invalid-request", "A part needs its batch and index.");
      const cursor = opened<FeedCursor>("viewer.changes", sent);
      const owner = ownerOf(access);
      if (!cursor || !sameViewer(cursor.owner, owner))
        return refuse("invalid-cursor", "This Hub gave no such feed cursor.");
      if (!sameGrant(cursor.owner, owner))
        return succeed(reset("grant-narrowed", cursor.streamSeq));
      if (
        cursor.owner.epoch !== owner.epoch ||
        cursor.trackerStamp !== trackersOf(access, cursor.query) ||
        Boolean(cursor.query.activeWork) !==
          Boolean(access.activeWork && cursor.query.views.includes("work"))
      )
        return succeed(reset("cursor-expired", cursor.streamSeq));
      if (storage.feedPurgeChanged(cursor.position, visible(access)))
        return succeed(reset("scope-changed", cursor.streamSeq));
      if (
        prepared &&
        storage.workLeftSince(prepared.position.serial, scope(access))
      )
        return succeed(reset("scope-changed", cursor.streamSeq));
      return batchId === undefined
        ? resultOf(
            changesFrom(cursor, sent, access, allowIcons, readInbox, prepared),
          )
        : held.part(payload, access);
    },
  };
}
