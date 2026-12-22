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
  ViewerRowUpdate,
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
  WorkItem,
} from "../../storage/index.ts";
import { accountHealth } from "./account-budgets.ts";
import { createHostCapacity, type FleetOptions } from "./host-capacity.ts";
import { inConflict, isOpenPull } from "./merge-facts.ts";
import {
  boundRepoIcons,
  iconHeadroom,
  iconsDigest,
  jsonBytes,
  MAX_FEED_REPLY_BYTES,
  MAX_REPO_ICONS_BYTES,
} from "./icon-budget.ts";
import {
  createInboxItems,
  INBOX_TRUNCATED,
  inboxItemHash,
  type InboxSnapshot,
  inboxStampOf,
  type InboxStorage,
} from "./inbox-items.ts";
import { type BoundRepository, storedRow, workRows } from "./work-rows.ts";

type FeedAccess = ViewerAccess & { readonly workRounds?: boolean | undefined };
type View = ViewerSnapshotRequest["payload"]["views"][number];
type Unstamped<T> = Omit<
  T,
  "grantRevision" | "grantExpiresAtMs" | "scopeDigest" | "serverTimeMs"
>;
export type Snapshot = Unstamped<ViewerSnapshotReply["payload"]>;
export type Batch = Unstamped<ViewerBatchReply["payload"]>;
type ResetReason = NonNullable<Batch["scopeInvalidation"]>["reason"];

export interface RecoveredFeedOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "workItem"
    | "openWorkItems"
    | "linkedItems"
    | "feedPosition"
    | "feedPurgeChanged"
    | "feedChanges"
    | "workLeftSince"
    | "keepSnapshot"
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
  readonly repoIcons?: (
    repositories: readonly BoundRepository[],
  ) => Readonly<Record<string, string>>;
}

const healthStampOf = (health: ViewerHealthSummary) =>
  createHash("sha256").update(JSON.stringify(health)).digest("base64url");
const watchesHealth = (views: readonly View[]) =>
  views.includes("health") || views.includes("work") || views.includes("inbox");
const watchesInbox = (views: readonly View[]) => views.includes("inbox");
/** Maximum distinct inbox states remembered for incremental change diffing. */
const MAX_SEEN_INBOX = 256;

const PAGE = 50;
/** Rows one snapshot may have. The Hub refuses more, and never cuts a list. */
const MAX_ROWS = 10_000;
/** Changes one cursor may reach over. More end it, and a new snapshot is less
 * to send. */
const MAX_CHANGES = 2_000;
/** Updates and removals in one part of a batch, as the contract allows. */
const MAX_DELTAS = 200;
const BATCH_LIFETIME_MS = 60_000;
const BATCHES_PER_VIEWER = 4;

interface Query {
  readonly views: readonly View[];
  readonly repoId: string | null;
}

interface FeedCursor {
  readonly owner: Owner;
  readonly query: Query;
  readonly position: FeedPosition;
  readonly streamSeq: number;
  readonly healthStamp?: string;
  readonly iconDigest?: string | undefined;
  readonly inboxStamp?: string | undefined;
}

interface PageCursor {
  readonly owner: Owner;
  readonly watermark: number;
  readonly sort: string;
  readonly workId: string;
}

interface HeldBatch {
  readonly cursor: string;
  readonly principalId: string;
  readonly parts: readonly Batch[];
  /** The decision its rows were read at. */
  readonly serial: number;
  readonly untilMs: number;
}

type Delta = { readonly row: ViewerRowUpdate } | { readonly gone: string };

/** The newest change first, then the work ID, so that no two rows tie. */
const sortOf = ({ updatedAtMs }: ViewerRowUpdate) =>
  String(Number.MAX_SAFE_INTEGER - updatedAtMs).padStart(16, "0");

/** Whether a snapshot of these views has a row for this work. Merge leaves out
 * a confirmed conflict, which a person settles from Work. */
const shownIn = ({ views }: Query, { item, open }: WorkItem) =>
  open &&
  (views.includes("work") ||
    (views.includes("merge") && isOpenPull(item) && !inConflict(item)));

/** Whether a snapshot of these views may ever have had a row for this work. */
const couldShow = ({ views }: Query, workId: string) =>
  views.includes("work") ||
  (views.includes("merge") && workId.startsWith("pull:"));

export function createRecoveredFeed({
  storage,
  repositories,
  cursorKey,
  recoveryEpoch,
  now,
  budgetHealth,
  sourceHealth,
  repoIcons,
}: RecoveredFeedOptions) {
  const { visible, rowOf } = workRows({ storage, repositories });
  const inboxSource = createInboxItems({ storage, repositories });
  const cursors = viewerCursors(cursorKey);
  const held = new Map<string, HeldBatch>();
  const seenInbox = new Map<
    string,
    {
      readonly items: readonly ViewerInboxItem[];
      readonly hashes: ReadonlyMap<string, string>;
    }
  >();
  const fleet = createHostCapacity({
    storage,
    repositories,
    cursorKey,
    recoveryEpoch,
    now,
  });

  function rememberInbox(stamp: string, items: readonly ViewerInboxItem[]) {
    if (seenInbox.has(stamp)) return;
    if (seenInbox.size >= MAX_SEEN_INBOX) {
      const oldest = seenInbox.keys().next().value;
      if (oldest !== undefined) seenInbox.delete(oldest);
    }
    seenInbox.set(stamp, {
      items,
      hashes: new Map(items.map((item) => [item.inboxId, inboxItemHash(item)])),
    });
  }

  function inboxFor(
    access: ViewerAccess,
    query: Query,
    nowMs: number,
  ): InboxSnapshot {
    return watchesInbox(query.views)
      ? inboxSource.items(access, within(access, query), nowMs)
      : { items: [], truncated: false };
  }

  function withTruncation(
    degradedSources: readonly string[],
    truncated: boolean,
  ): string[] {
    if (!truncated || degradedSources.includes(INBOX_TRUNCATED))
      return [...degradedSources];
    return [...degradedSources.slice(0, 63), INBOX_TRUNCATED];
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

  function inboxOnlyDegraded(
    access: ViewerAccess,
    query: Query,
    truncated: boolean,
  ): string[] {
    const base =
      watchesInbox(query.views) &&
      access.capabilities.includes("health.read") &&
      sourceHealth
        ? sourceHealth(within(access, query)).degradedSources
        : [];
    return withTruncation(base, truncated);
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
    if (!canSeeHealth(access, views))
      return {
        ...summary,
        degradedSources: inboxOnlyDegraded(access, query, truncated),
      };
    const repositoryIds = visible(access);
    const sourceBudgetWaits = budgetHealth?.(repositoryIds);
    const source = access.capabilities.includes("health.read")
      ? sourceHealth?.(repositoryIds)
      : undefined;
    return {
      ...summary,
      ...(sourceBudgetWaits?.length ? { sourceBudgetWaits } : {}),
      ...(source ?? {}),
      degradedSources: withTruncation(
        source?.degradedSources ?? summary.degradedSources,
        truncated,
      ),
      quarantineActive: storage.quarantine().active,
      activeHosts: access.visibleHostIds.length,
      hosts: fleet.hosts(access).items,
      escalatedEffects: storage
        .escalatedWork()
        .filter((workId) => storage.workItem(workId, repositoryIds)).length,
    };
  }

  /** Every row of a query, at one position. Nothing is decided in between,
   * because the read does not wait for anything. */
  function build(access: ViewerAccess, query: Query) {
    const nowMs = now();
    const position = storage.feedPosition(nowMs, visible(access));
    const inbox = inboxFor(access, query, nowMs);
    const inboxStamp = watchesInbox(query.views)
      ? inboxStampOf(inbox.items)
      : undefined;
    if (inboxStamp !== undefined) rememberInbox(inboxStamp, inbox.items);
    const inboxMeta =
      inboxStamp !== undefined
        ? {
            inboxStamp,
            inbox: inbox.items,
            inboxTruncated: inbox.truncated,
          }
        : {};
    // Health and the Inbox have no rows, and Health is asked for often.
    if (!query.views.some((view) => view === "work" || view === "merge"))
      return { position, rows: [], ...inboxMeta };
    const found = storage.openWorkItems(within(access, query), MAX_ROWS);
    if (found.total > MAX_ROWS) return undefined;
    const rows = found.items
      .filter((work) => shownIn(query, work))
      .map((work) => rowOf(work, access, nowMs))
      .filter((row) => row !== undefined)
      .map((row) => ({
        sort: sortOf(row),
        workId: row.workId,
        body: JSON.stringify(row),
      }));
    return { position, rows, ...inboxMeta };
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
      rememberInbox(stamp, found.inbox);
      return { inboxStamp: stamp, inbox: includeIcons ? found.inbox : [] };
    }
    const remembered =
      found.inboxStamp === undefined
        ? undefined
        : seenInbox.get(found.inboxStamp);
    return remembered
      ? {
          inboxStamp: found.inboxStamp,
          inbox: includeIcons ? remembered.items : [],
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
    },
    includeIcons: boolean,
    allowIcons: boolean,
  ): ViewerResult<Snapshot> {
    const resolved = resolvePageInbox(query, found, includeIcons);
    if (!resolved)
      return refuse("cursor-invalid", "No such page of this snapshot is kept.");
    const owner = ownerOf(access);
    const rows = found.rows.slice(0, limit);
    const last = rows.at(-1);
    const hasMore = found.rows.length > limit;
    const summary = health(access, query, found.inboxTruncated ?? false);
    const base = {
      page: {
        limit,
        hasMore,
        nextCursor:
          hasMore && last
            ? cursors.seal("viewer.snapshot", {
                owner,
                watermark,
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
    { watermark, sort, workId }: Omit<PageCursor, "owner">,
    includeIcons: boolean,
    allowIcons: boolean,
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
      page(access, query, limit, watermark, found, includeIcons, allowIcons)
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
      (own?.owner.epoch === owner.epoch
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

  /** What the viewer is told of one changed work ID: its row while a snapshot
   * would have it, its removal once it would not, and nothing at all when it
   * never was in the viewer's repositories. */
  function deltaOf(
    access: ViewerAccess,
    query: Query,
    repositoryIds: readonly string[],
    [workId, left]: readonly [string, readonly string[]],
    nowMs: number,
  ): Delta | undefined {
    const work = storage.workItem(workId, repositoryIds);
    const row =
      work && shownIn(query, work) ? rowOf(work, access, nowMs) : undefined;
    if (row) return { row };
    return couldShow(query, workId) &&
      (work || left.some((id) => repositoryIds.includes(id)))
      ? { gone: workId }
      : undefined;
  }

  const updatesOf = (part: readonly Delta[]) =>
    part.flatMap((delta) => ("row" in delta ? [delta.row] : []));
  const removalsOf = (part: readonly Delta[]) =>
    part.flatMap((delta) => ("gone" in delta ? [delta.gone] : []));

  function splitLayout(
    firstPart: readonly Delta[],
    rowParts: number,
    healthDelta: ViewerHealthSummary | undefined,
    repoIconsDelta: Readonly<Record<string, string>> | undefined,
    inboxFields: {
      readonly inboxUpdates?: ViewerInboxItem[];
      readonly inboxRemovals?: string[];
    },
    hasInbox: boolean,
  ) {
    const firstRowsBytes = jsonBytes({
      updates: updatesOf(firstPart),
      removals: removalsOf(firstPart),
      ...(healthDelta ? { healthDelta } : {}),
    });
    const inboxBytes = jsonBytes(inboxFields);
    const separateInbox =
      hasInbox &&
      firstPart.length > 0 &&
      firstRowsBytes + inboxBytes + 64 > MAX_FEED_REPLY_BYTES;
    const firstTotalBytes = firstRowsBytes + (separateInbox ? 0 : inboxBytes);
    const separateIcons =
      repoIconsDelta !== undefined &&
      (firstPart.length > 0 || (hasInbox && !separateInbox)) &&
      firstTotalBytes + jsonBytes(repoIconsDelta) + 64 > MAX_FEED_REPLY_BYTES;
    return {
      inboxPartIndex: separateInbox ? rowParts : 0,
      total: rowParts + (separateInbox ? 1 : 0) + (separateIcons ? 1 : 0),
      separateIcons,
    };
  }

  function split(
    deltas: readonly Delta[],
    streamSeq: number,
    cursorAt: (streamSeq: number) => string,
    healthDelta: ViewerHealthSummary | undefined,
    repoIconsDelta: Readonly<Record<string, string>> | undefined,
    inboxUpdates: readonly ViewerInboxItem[],
    inboxRemovals: readonly string[],
  ): readonly Batch[] {
    const rowParts = Math.max(1, Math.ceil(deltas.length / MAX_DELTAS));
    const slices = Array.from({ length: rowParts }, (_, index) =>
      deltas.slice(index * MAX_DELTAS, (index + 1) * MAX_DELTAS),
    );
    const hasInbox = inboxUpdates.length > 0 || inboxRemovals.length > 0;
    const inboxFields = {
      ...(inboxUpdates.length ? { inboxUpdates: [...inboxUpdates] } : {}),
      ...(inboxRemovals.length ? { inboxRemovals: [...inboxRemovals] } : {}),
    };
    const { inboxPartIndex, total, separateIcons } = splitLayout(
      slices[0] ?? [],
      rowParts,
      healthDelta,
      repoIconsDelta,
      inboxFields,
      hasInbox,
    );
    const batchId = crypto.randomUUID().replaceAll("-", "");
    const iconsIndex = separateIcons ? total - 1 : 0;
    return Array.from({ length: total }, (_, index) => {
      const part = slices[index] ?? [];
      const seq = streamSeq + index;
      const meta =
        total > 1 ? { batchId, batchPart: index + 1, batchTotal: total } : {};
      return {
        cursor: index === total - 1 ? cursorAt(seq) : null,
        ...meta,
        streamSeq: seq,
        ...(index === 0 && healthDelta ? { healthDelta } : {}),
        ...(hasInbox && index === inboxPartIndex ? inboxFields : {}),
        ...(repoIconsDelta !== undefined && index === iconsIndex
          ? { repoIcons: repoIconsDelta }
          : {}),
        updates: updatesOf(part),
        removals: removalsOf(part),
      };
    });
  }

  /** Keep the parts of a batch, so that all of them are of one moment. */
  function hold(batch: HeldBatch, nowMs: number) {
    for (const [id, { untilMs }] of held) if (untilMs <= nowMs) held.delete(id);
    const own = [...held].filter(
      ([, { principalId }]) => principalId === batch.principalId,
    );
    for (const [id] of own.slice(
      0,
      Math.max(0, 1 + own.length - BATCHES_PER_VIEWER),
    ))
      held.delete(id);
    held.set(batch.parts[0]?.batchId ?? "", batch);
  }

  function heldPart(
    { cursor, batchId = "", partIndex = 0 }: ViewerChangesRequest["payload"],
    access: ViewerAccess,
  ): ViewerResult<Batch> {
    const batch = held.get(batchId);
    const part = batch?.parts[partIndex - 1];
    return part &&
      batch.cursor === cursor &&
      batch.principalId === access.principalId &&
      batch.untilMs > now() &&
      !storage.workLeftSince(batch.serial, visible(access))
      ? succeed(part)
      : // The client starts over from the cursor it saved.
        refuse("hub-busy", "The Hub does not hold this batch any more.");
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
  function read(query: Query, since: FeedPosition, access: FeedAccess) {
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
      .map((entry) => deltaOf(access, query, repositoryIds, entry, nowMs))
      .filter((delta) => delta !== undefined);
    const { position, roundsOnly } = changes;
    return deltas.length > MAX_CHANGES
      ? undefined
      : { nowMs, position, deltas, roundsOnly };
  }

  function inboxDiff(
    cursor: FeedCursor,
    access: ViewerAccess,
    nowMs: number,
  ):
    | {
        readonly inboxStamp: string | undefined;
        readonly truncated: boolean;
        readonly updates: readonly ViewerInboxItem[];
        readonly removals: readonly string[];
      }
    | undefined {
    if (!watchesInbox(cursor.query.views))
      return {
        inboxStamp: undefined,
        truncated: false,
        updates: [],
        removals: [],
      };
    const { items: current, truncated } = inboxFor(access, cursor.query, nowMs);
    const nextStamp = inboxStampOf(current);
    if (nextStamp === cursor.inboxStamp)
      return { inboxStamp: nextStamp, truncated, updates: [], removals: [] };
    const prior =
      cursor.inboxStamp === undefined
        ? undefined
        : seenInbox.get(cursor.inboxStamp)?.hashes;
    if (!prior) return undefined;
    const currentIds = new Set(current.map(({ inboxId }) => inboxId));
    const updates = current.filter(
      (item) => prior.get(item.inboxId) !== inboxItemHash(item),
    );
    const removals = [...prior.keys()].filter((id) => !currentIds.has(id));
    rememberInbox(nextStamp, current);
    return { inboxStamp: nextStamp, truncated, updates, removals };
  }

  function changesFrom(
    cursor: FeedCursor,
    sent: string,
    access: FeedAccess,
    allowIcons: boolean,
  ) {
    const { owner, query, streamSeq } = cursor;
    const found = read(query, cursor.position, access);
    if (!found) return reset("cursor-expired", streamSeq);
    const { nowMs, position, deltas } = found;
    const inbox = inboxDiff(cursor, access, nowMs);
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
    const cursorAt = (seq: number) =>
      feedCursor({
        owner,
        query,
        position,
        streamSeq: seq,
        healthStamp,
        iconDigest: nextIconDigest,
        ...(inbox.inboxStamp !== undefined
          ? { inboxStamp: inbox.inboxStamp }
          : {}),
      });
    if (
      !deltas.length &&
      !healthDelta &&
      repoIconsDelta === undefined &&
      !inbox.updates.length &&
      !inbox.removals.length
    )
      return {
        cursor: cursorAt(streamSeq),
        streamSeq,
        updates: [],
        removals: [],
      };
    const parts = split(
      deltas,
      Math.max(nowMs, streamSeq + 1),
      cursorAt,
      healthDelta,
      repoIconsDelta,
      inbox.updates,
      inbox.removals,
    );
    if (parts.length > 1)
      hold(
        {
          cursor: sent,
          principalId: access.principalId,
          parts,
          serial: position.serial,
          untilMs: nowMs + BATCH_LIFETIME_MS,
        },
        nowMs,
      );
    return parts[0] ?? reset("cursor-expired", streamSeq);
  }

  const queryOf = ({
    views,
    repoFilter,
  }: ViewerSnapshotRequest["payload"]): Query => ({
    views: [...new Set(views)].sort((a, b) => a.localeCompare(b)),
    repoId: repoFilter ?? null,
  });

  function metaChanged(
    cursor: FeedCursor,
    access: ViewerAccess,
    allowIcons: boolean,
  ): boolean {
    const inbox = watchesInbox(cursor.query.views)
      ? inboxFor(access, cursor.query, now())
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

  return {
    hostCapacity: fleet.page,
    /** One page of a snapshot, read without waiting. Undefined asks the caller
     * to `keep` the rows first and to come back with the watermark. */
    snapshot(
      payload: ViewerSnapshotRequest["payload"],
      access: ViewerAccess,
      watermark?: number,
      allowIcons = true,
    ): ViewerResult<Snapshot> | undefined {
      const query = queryOf(payload);
      const { limit = PAGE, pageCursor } = payload;
      return pageCursor === undefined
        ? firstPage(access, query, limit, watermark, allowIcons)
        : laterPage(access, query, limit, pageCursor, allowIcons);
    },

    /** Copy the rows of a snapshot that has more than one page. */
    async keep(
      payload: ViewerSnapshotRequest["payload"],
      access: ViewerAccess,
    ): Promise<ViewerResult<number>> {
      const query = queryOf(payload);
      let complete = true;
      const kept = await storage.keepSnapshot(
        snapshotKey(access, query),
        now(),
        () => {
          const built = build(access, query);
          complete = built !== undefined;
          return {
            repositoryIds: visible(access),
            ...(built ?? { position: storage.feedPosition(now()), rows: [] }),
          };
        },
      );
      if (!kept.ok)
        return kept.code === "busy"
          ? refuse("hub-busy", "The Hub database is locked.")
          : refuse("recovery-paused", "The Hub could not keep the snapshot.");
      return complete ? succeed(kept.value) : tooMany();
    },

    /** Where a held poll looks on from while there is nothing to tell after
     * `since`, or undefined once `changes` has an answer. */
    quietSince(
      { cursor: sent, batchId }: ViewerChangesRequest["payload"],
      access: FeedAccess,
      since?: FeedPosition,
      allowIcons = true,
    ): FeedPosition | "review-rounds" | undefined {
      const cursor = opened<FeedCursor>("viewer.changes", sent);
      if (!cursor || batchId !== undefined || !follows(cursor.owner, access))
        return undefined;
      if (storage.feedPurgeChanged(cursor.position, visible(access)))
        return undefined;
      if (metaChanged(cursor, access, allowIcons)) return undefined;
      const found = read(cursor.query, since ?? cursor.position, access);
      if (found?.deltas.length === 0) return found.position;
      return found?.roundsOnly ? "review-rounds" : undefined;
    },

    /** What changed since the cursor, read without waiting. With nothing new
     * the batch is empty and its cursor is further on. */
    changes(
      payload: ViewerChangesRequest["payload"],
      access: FeedAccess,
      allowIcons = true,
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
      if (cursor.owner.epoch !== owner.epoch)
        return succeed(reset("cursor-expired", cursor.streamSeq));
      if (storage.feedPurgeChanged(cursor.position, visible(access)))
        return succeed(reset("scope-changed", cursor.streamSeq));
      return batchId === undefined
        ? succeed(changesFrom(cursor, sent, access, allowIcons))
        : heldPart(payload, access);
    },
  };
}
