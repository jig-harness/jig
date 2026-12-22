// Scope: `viewer.snapshot` and `viewer.changes` over the recovered storage. Work
// and Merge are one set of rows, read at one position, so a change reaches both
// in one batch. Every reply is built within the viewer's repositories, and a
// cursor serves only the viewer, the grant and the query that it was made for.
import { createHash } from "node:crypto";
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
import type {
  FeedPosition,
  RecoveredHubStorage,
  SnapshotKey,
  SnapshotRow,
} from "../../storage/index.ts";
import { dashboardRoster, dashboardRosters } from "./dashboard-roster.ts";
import { heldFeedBatches, splitBatch } from "./feed-batch.ts";
import {
  feedDelta,
  type FeedAccess,
  type FeedRead,
  type FeedQuery as Query,
  MAX_CHANGES,
  type PreparedChanges,
  type PrepareOptions,
  readChangesInSlices,
} from "./feed-read-slices.ts";
import type { FeedCursor, PageCursor } from "./feed-cursors.ts";
import { accountHealth } from "./account-budgets.ts";
import { createHostCapacity, type FleetOptions } from "./host-capacity.ts";
import {
  boundRepoIcons,
  iconHeadroom,
  iconsDigest,
  MAX_REPO_ICONS_BYTES,
} from "./icon-budget.ts";
import {
  createInboxItems,
  type InboxSnapshot,
  inboxStampOf,
  type InboxStorage,
  withInboxTruncation,
} from "./inbox-items.ts";
import { createSeenInbox, type InboxDiff } from "./seen-inbox.ts";
import { type BoundRepository, storedRow, workRows } from "./work-rows.ts";
import {
  keepWorkSnapshot,
  persistWorkSnapshot,
  queueWorkSnapshots,
  readWorkSnapshot,
  snapshotRows,
} from "./work-snapshot.ts";

type View = ViewerSnapshotRequest["payload"]["views"][number];
type Unstamped<T> = Omit<
  T,
  "grantRevision" | "grantExpiresAtMs" | "scopeDigest" | "serverTimeMs"
>;
export type Snapshot = Unstamped<ViewerSnapshotReply["payload"]> & {
  readonly currentActiveWork?: true;
};
export type Batch = Unstamped<ViewerBatchReply["payload"]>;
type ResetReason = NonNullable<Batch["scopeInvalidation"]>["reason"];

export interface RecoveredFeedOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "workItem"
    | "openWorkItems"
    | "linkedItems"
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
  > &
    FleetOptions["storage"] &
    InboxStorage;
  readonly repositories: readonly BoundRepository[];
  /** A secret of this Hub instance for nothing but these cursors. */
  readonly cursorKey: Uint8Array;
  /** A restore raises it, which ends every cursor made before. */
  readonly recoveryEpoch: number;
  readonly now: () => number;
  readonly budgetHealth?: (
    repositoryIds: readonly string[],
  ) => ViewerHealthSummary["sourceBudgetWaits"];
  /** What is held back from the sources of these repositories, and which of
   * them are short of facts. Only a Hub that reads sources can say, so an empty
   * list of sources means that none is short only where holds come with it. */
  readonly sourceHealth?: (
    repositoryIds: readonly string[],
  ) => Required<
    Pick<ViewerHealthSummary, "hubCircuitBreakers" | "degradedSources">
  > &
    Pick<ViewerHealthSummary, "tokenRenewals">;
  readonly pickupLabels?: readonly string[];
  readonly repoIcons?: (
    repositories: readonly BoundRepository[],
  ) => Readonly<Record<string, string>>;
}

const healthStampOf = (health: ViewerHealthSummary) =>
  createHash("sha256").update(JSON.stringify(health)).digest("base64url");
const watchesHealth = (views: readonly View[]) =>
  views.includes("health") || views.includes("work") || views.includes("inbox");
const watchesInbox = (views: readonly View[]) => views.includes("inbox");

const PAGE = 50;
/** Rows one snapshot may have. The Hub refuses more, and never cuts a list. */
const MAX_ROWS = 10_000;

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
}: RecoveredFeedOptions) {
  const { visible, rowOf } = workRows({ storage, repositories });
  const inboxSource = createInboxItems({ storage, repositories });
  const cursors = viewerCursors(cursorKey);
  const held = heldFeedBatches(now, (serial, access) =>
    storage.workLeftSince(serial, visible(access)),
  );
  const seenInbox = createSeenInbox();
  const rosters = dashboardRosters();
  const dashboard = dashboardRoster(repositories, pickupLabels);
  const copySnapshot = queueWorkSnapshots();
  const fleet = createHostCapacity({
    storage,
    repositories,
    cursorKey,
    recoveryEpoch,
    now,
  });

  function inboxFor(
    access: ViewerAccess,
    query: Query,
    nowMs: number,
  ): InboxSnapshot {
    return watchesInbox(query.views)
      ? inboxSource.items(access, within(access, query), nowMs)
      : { items: [], truncated: false };
  }

  const ownerOf = (access: ViewerAccess) => cursorOwner(access, recoveryEpoch);

  const within = (access: ViewerAccess, { repoId }: Query) =>
    visible(access, repoId === null ? undefined : [repoId]);

  function opened<T>(purpose: string, sent: string): T | undefined {
    const found = cursors.open(purpose, sent);
    return found.ok ? (found.value as T) : undefined;
  }

  const feedCursor = (content: FeedCursor) =>
    cursors.seal("viewer.changes", content);

  const canSeeHealth = (access: ViewerAccess, views: readonly View[]) =>
    views.includes("health") &&
    (access.capabilities.includes("health.read") ||
      access.capabilities.includes("fleet.read"));

  const wantsIcons = (
    access: ViewerAccess,
    views: readonly View[],
    allowIcons: boolean,
  ) =>
    allowIcons &&
    access.audience === "browser" &&
    (views.includes("work") ||
      views.includes("merge") ||
      views.includes("inbox"));

  function iconsOf(
    access: ViewerAccess,
    query: Query,
    allowIcons: boolean,
  ): Readonly<Record<string, string>> | undefined {
    if (!wantsIcons(access, query.views, allowIcons) || !repoIcons)
      return undefined;
    const allowed = new Set(within(access, query));
    const shown = repositories.filter(({ repositoryId }) =>
      allowed.has(repositoryId),
    );
    const allowedRepos = new Set(shown.map(({ repoId }) => repoId));
    const raw = repoIcons(shown);
    const scoped: Record<string, string> = {};
    for (const [repoId, uri] of Object.entries(raw)) {
      if (allowedRepos.has(repoId)) scoped[repoId] = uri;
    }
    const bounded = boundRepoIcons(scoped, MAX_REPO_ICONS_BYTES);
    return Object.keys(bounded).length > 0 ? bounded : undefined;
  }

  function health(access: ViewerAccess, query: Query, inboxTruncated = false) {
    const { views } = query;
    const summary: ViewerHealthSummary = {
      quarantineActive: false,
      activeHosts: 0,
      degradedSources: [],
      escalatedEffects: 0,
    };
    if (watchesHealth(views))
      Object.assign(
        summary,
        accountHealth(
          storage,
          access,
          repositories.filter(({ repoId }) =>
            access.repositories.includes(repoId),
          ),
          views.includes("health"),
          now(),
        ),
      );
    const truncated = watchesInbox(views) && inboxTruncated;
    if (!canSeeHealth(access, views)) {
      const source =
        watchesInbox(views) && access.capabilities.includes("health.read")
          ? sourceHealth?.(within(access, query))
          : undefined;
      return {
        ...summary,
        degradedSources: withInboxTruncation(
          source?.degradedSources ?? [],
          truncated,
        ),
      };
    }
    const repositoryIds = visible(access);
    const sourceBudgetWaits = budgetHealth?.(repositoryIds);
    const source = access.capabilities.includes("health.read")
      ? sourceHealth?.(repositoryIds)
      : undefined;
    return {
      ...summary,
      ...(sourceBudgetWaits?.length ? { sourceBudgetWaits } : {}),
      ...(source ?? {}),
      degradedSources: withInboxTruncation(
        source?.degradedSources ?? summary.degradedSources,
        truncated,
      ),
      quarantineActive: storage.quarantine().active,
      ...fleet.summary(access),
      escalatedEffects: storage
        .escalatedWork()
        .filter((workId) => storage.workItem(workId, repositoryIds)).length,
    };
  }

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
      within(access, query),
      MAX_ROWS,
      undefined,
      undefined,
      {
        linkedRepositories: visible(access),
        rejectOverflow: true,
      },
    );
    if (found.total > MAX_ROWS) return undefined;
    return {
      ...context,
      rows: snapshotRows(found, access, query, nowMs, rowOf),
    };
  }

  function resolvePageInbox(
    query: Query,
    found: {
      readonly inboxStamp?: string;
      readonly inbox?: readonly ViewerInboxItem[];
    },
    includeIcons: boolean,
  ):
    | {
        readonly inboxStamp: string | undefined;
        readonly inbox: readonly ViewerInboxItem[];
      }
    | undefined {
    if (!watchesInbox(query.views))
      return { inboxStamp: found.inboxStamp, inbox: [] };
    if (found.inbox !== undefined) {
      const stamp = found.inboxStamp ?? inboxStampOf(found.inbox);
      seenInbox.remember(stamp, found.inbox);
      return { inboxStamp: stamp, inbox: includeIcons ? found.inbox : [] };
    }
    const remembered =
      found.inboxStamp === undefined
        ? undefined
        : seenInbox.items(found.inboxStamp);
    return remembered
      ? {
          inboxStamp: found.inboxStamp,
          inbox: includeIcons ? remembered : [],
        }
      : undefined;
  }

  function pageIcons(
    availableIcons: Readonly<Record<string, string>> | undefined,
    base: object,
    includeIcons: boolean,
  ) {
    const delivered =
      includeIcons && availableIcons
        ? boundRepoIcons(availableIcons, iconHeadroom(base))
        : undefined;
    const shownIcons =
      delivered && Object.keys(delivered).length > 0 ? delivered : undefined;
    return {
      shownIcons,
      cursorIcons: includeIcons ? shownIcons : availableIcons,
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
    },
    includeIcons: boolean,
    allowIcons: boolean,
    initialHealth?: ViewerHealthSummary,
  ): ViewerResult<Snapshot> {
    const resolved = resolvePageInbox(query, found, includeIcons);
    if (!resolved)
      return refuse("cursor-invalid", "No such page of this snapshot is kept.");
    const owner = ownerOf(access);
    const rows = found.rows.slice(0, limit);
    const last = rows.at(-1);
    const hasMore = found.rows.length > limit;
    const summary =
      initialHealth ?? health(access, query, found.inboxTruncated);
    const base = {
      page: {
        limit,
        hasMore,
        nextCursor:
          hasMore && last
            ? cursors.seal("viewer.snapshot", {
                owner,
                watermark,
                roster: found.roster,
                sort: last.sort,
                workId: last.workId,
              } satisfies PageCursor)
            : null,
        watermarkRevision: watermark,
        totalEstimate: found.total,
      },
      streamSeq: watermark,
      rows: rows.map(({ body }) => storedRow(body)),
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
        position: found.position,
        streamSeq: watermark,
        roster: found.roster,
        healthStamp: healthStampOf(summary),
        iconDigest: iconsDigest(cursorIcons),
        ...(resolved.inboxStamp !== undefined
          ? { inboxStamp: resolved.inboxStamp }
          : {}),
      }),
      ...base,
      ...(shownIcons ? { repoIcons: shownIcons } : {}),
    });
  }

  const snapshotKey = (access: ViewerAccess, query: Query): SnapshotKey => ({
    principalId: access.principalId,
    grantRevision: access.grantRevision,
    scopeDigest: access.scopeDigest,
    audience: access.audience,
    queryDigest: JSON.stringify(query),
  });

  function keptPage(
    access: ViewerAccess,
    query: Query,
    limit: number,
    { watermark, sort, workId, roster }: Omit<PageCursor, "owner">,
    includeIcons: boolean,
    allowIcons: boolean,
    initialHealth?: ViewerHealthSummary,
  ): ViewerResult<Snapshot> | undefined {
    const found = storage.snapshotPage(
      snapshotKey(access, query),
      watermark,
      { sort, workId },
      limit + 1,
      now(),
    );
    return (
      found &&
      page(
        access,
        query,
        limit,
        watermark,
        { ...found, roster },
        includeIcons,
        allowIcons,
        initialHealth,
      )
    );
  }

  function laterPage(
    access: ViewerAccess,
    query: Query,
    limit: number,
    pageCursor: string,
    allowIcons: boolean,
  ): ViewerResult<Snapshot> {
    const cursor = opened<PageCursor>("viewer.snapshot", pageCursor);
    const owner = ownerOf(access);
    const own = cursor && sameViewer(cursor.owner, owner) ? cursor : undefined;
    if (own && !sameGrant(own.owner, owner))
      return refuse("grant-changed", "The grant changed between the pages.");
    return (
      (own?.owner.epoch === owner.epoch &&
      Boolean(own.roster) === Boolean(query.activeWork)
        ? keptPage(access, query, limit, own, false, allowIcons)
        : undefined) ??
      refuse("cursor-invalid", "No such page of this snapshot is kept.")
    );
  }

  const tooMany = () => refuse("hub-busy", "The snapshot has too many rows.");

  /** The first page, or undefined when there are more and no copy has them. */
  function firstPage(
    access: ViewerAccess,
    query: Query,
    limit: number,
    watermark: number | undefined,
    allowIcons: boolean,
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
      );
    // `keep` reads every row itself. Work shows all that is counted here, so
    // more than a page of it needs no reading first.
    if (query.views.includes("work")) {
      const { total } = storage.openWorkItems(within(access, query), 0);
      if (total > MAX_ROWS) return tooMany();
      if (total > limit) return undefined;
    }
    const built = build(access, query);
    if (!built) return tooMany();
    return built.rows.length > limit
      ? undefined
      : page(
          access,
          query,
          limit,
          built.position.atMs,
          { ...built, total: built.rows.length },
          true,
          allowIcons,
        );
  }

  async function snapshotInSlices(
    payload: ViewerSnapshotRequest["payload"],
    access: ViewerAccess,
    allowIcons: boolean,
    signal: AbortSignal,
    renew: () => Promise<ViewerAccess>,
    activeWork?: boolean,
  ): Promise<ViewerResult<Snapshot>> {
    const query = queryOf(payload, activeWork);
    const { limit = PAGE } = payload;
    // Sampled in the turn that pins the rows. Later decisions are for the feed.
    let sampled: ViewerHealthSummary | undefined;
    const built = await readWorkSnapshot(
      storage,
      repositories,
      query,
      access,
      within(access, query),
      visible(access),
      MAX_ROWS,
      () => {
        sampled = health(access, query);
        return now();
      },
      signal,
      query.activeWork ? dashboard : undefined,
    );
    if (!built) return tooMany();
    const roster = query.activeWork
      ? rosters.remember(built.rows.map(({ workId }) => workId))
      : undefined;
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
      if (
        storage.feedPurgeChanged(built.position, built.repositoryIds) ||
        storage.workLeftSince(built.position.serial, built.repositoryIds)
      )
        return refuse("hub-busy", "The work changed while the Hub read it.");
      const snapshot = page(
        reader,
        query,
        limit,
        built.position.atMs,
        { ...built, roster, total: built.rows.length },
        true,
        allowIcons,
        initialHealth,
      );
      // A single, still-current compact reply can confirm the whole view.
      const current =
        query.activeWork &&
        storage.feedPosition(now(), built.repositoryIds).serial ===
          built.position.serial;
      return current && snapshot.ok
        ? succeed({ ...snapshot.value, currentActiveWork: true })
        : snapshot;
    }
    const kept = await copySnapshot(() =>
      persistWorkSnapshot(storage, snapshotKey(access, query), built, now()),
    );
    if (!kept.ok) return kept;
    const reader = await renew();
    const shown = keptPage(
      reader,
      query,
      limit,
      { watermark: kept.value, roster, sort: "", workId: "" },
      true,
      allowIcons,
      initialHealth,
    );
    return (
      shown ??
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

  /** What a reader of this query is told since a position, or undefined when a
   * new snapshot has to take its place. */
  function read(
    query: Query,
    since: FeedPosition,
    access: FeedAccess,
  ): FeedRead | undefined {
    if (query.activeWork) return undefined;
    const nowMs = now();
    const repoIds = visible(access);
    const changes = storage.feedChanges(
      since,
      nowMs,
      repoIds,
      access.workRounds,
    );
    if (!changes) return undefined;
    const repositoryIds = within(access, query);
    const deltas = [...changes.work]
      .map((entry) =>
        feedDelta(
          storage.workItem,
          rowOf,
          access,
          query,
          repositoryIds,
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
    if (parts.length > 1)
      held.hold(
        {
          cursor: sent,
          principalId: access.principalId,
          parts,
          serial: position.serial,
          untilMs: nowMs + held.lifetimeMs,
        },
        nowMs,
      );
    return parts[0] ?? reset("cursor-expired", streamSeq);
  }

  const queryOf = (
    { views, repoFilter }: ViewerSnapshotRequest["payload"],
    activeWork = false,
  ): Query => ({
    ...(activeWork && views.includes("work") ? { activeWork } : {}),
    views: [...new Set(views)].sort((a, b) => a.localeCompare(b)),
    repoId: repoFilter ?? null,
  });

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
      !follows(cursor.owner, access) ||
      Boolean(cursor.query.activeWork) !==
        Boolean(access.activeWork && cursor.query.views.includes("work"))
    )
      return undefined;
    const previous = cursor.roster && rosters.get(cursor.roster);
    if (cursor.query.activeWork && !previous) return undefined;
    return readChangesInSlices({
      storage,
      now,
      repositories,
      repositoryIds: visible(access),
      scoped: within(access, cursor.query),
      query: cursor.query,
      ...(previous ? { dashboard: { read: dashboard, previous } } : {}),
      access,
      owner: ownerOf(access),
      cursorPosition: cursor.position,
      options,
      signal,
    });
  }

  return {
    hostCapacity: fleet.page,
    snapshotInSlices,
    prepareChanges,
    /** One page of a snapshot, read without waiting. Undefined asks the caller
     * to `keep` the rows first and to come back with the watermark. */
    snapshot(
      payload: ViewerSnapshotRequest["payload"],
      access: ViewerAccess,
      watermark?: number,
      allowIcons = true,
      activeWork = false,
    ): ViewerResult<Snapshot> | undefined {
      const query = queryOf(payload, activeWork);
      const { limit = PAGE, pageCursor } = payload;
      return pageCursor === undefined
        ? firstPage(access, query, limit, watermark, allowIcons)
        : laterPage(access, query, limit, pageCursor, allowIcons);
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
          key: snapshotKey(access, query),
          content: {
            ...snapshotContext(access, query, nowMs),
            repositoryIds: visible(access),
          },
          within: within(access, query),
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
        !follows(cursor.owner, access) ||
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

    /** What changed since the cursor, read without waiting. With nothing new
     * the batch is empty and its cursor is further on. */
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
        Boolean(cursor.query.activeWork) !==
          Boolean(access.activeWork && cursor.query.views.includes("work"))
      )
        return succeed(reset("cursor-expired", cursor.streamSeq));
      if (storage.feedPurgeChanged(cursor.position, visible(access)))
        return succeed(reset("scope-changed", cursor.streamSeq));
      if (
        prepared &&
        storage.workLeftSince(prepared.position.serial, visible(access))
      )
        return succeed(reset("scope-changed", cursor.streamSeq));
      return batchId === undefined
        ? succeed(
            changesFrom(cursor, sent, access, allowIcons, readInbox, prepared),
          )
        : held.part(payload, access);
    },
  };
}
