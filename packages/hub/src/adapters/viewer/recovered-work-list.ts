// Scope: `work.list` over the recovered storage. The viewer's repositories are
// settled before anything is read, so a hidden item is in no page and no count.
// A cursor serves only the viewer, the grant and the query it was made for.
import { measurementReader } from "./measurement-reader.ts";
import { wholeFleetAccess } from "../../core/viewer/access.ts";
import { createHash } from "node:crypto";
import type {
  ViewerRowUpdate,
  WorkListReply,
  WorkListRequest,
} from "@jig/protocol/contract";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage, WorkItems } from "../../storage/index.ts";
import {
  type ReadStorage,
  type ReadTurn,
  scanWork,
  goingPastDamage,
} from "../../storage/viewer-read.ts";
import { sourceItemOf } from "../../storage/work-id.ts";
import type { WorkCandidate, WorkItem } from "../../storage/work-items.ts";
import type { SourceItemRef } from "../../storage/source-model.ts";
import {
  type CursorOwner,
  ownerOf,
  sameGrant,
  sameViewer,
  viewerCursors,
} from "./cursor.ts";
import {
  compareKeys,
  matches,
  orderOf,
  searchFilter,
  type SortKey,
  type WorkOrderTerm,
  sortKey,
} from "./work-query.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type Query = WorkListRequest["payload"];
export type WorkPage = Pick<
  WorkListReply["payload"],
  "items" | "page" | "groupCounts" | "endedAttempts"
>;

export interface RecoveredWorkListOptions {
  readonly storage: Pick<RecoveredHubStorage, "openWorkItems" | "linkedItems"> &
    Partial<Pick<RecoveredHubStorage, "endedWork24h">>;
  readonly repositories: readonly BoundRepository[];
  /** The bindings a machine's day is read against: the native ones, whose
   * measurements a grant can see. */
  readonly measuredRepositories?: readonly BoundRepository[];
  readonly pickupLabels?: readonly string[];
  /** A secret of this Hub instance for nothing but cursors. */
  readonly cursorKey: Uint8Array;
  /** A restore raises it, which ends every cursor made before. */
  readonly recoveryEpoch: number;
  readonly now: () => number;
}

type ReadEnded = RecoveredHubStorage["endedWork24h"];

interface EndedWork {
  /** Attempts of each item, as the day's figures count them. */
  readonly attempts: ReadonlyMap<string, number>;
  readonly partial: boolean;
  readonly refs: readonly SourceItemRef[];
}

interface ListCursor {
  readonly owner: CursorOwner;
  readonly query: string;
  readonly watermark: number;
  /** The last row of the page before. */
  readonly after: SortKey;
}

const PAGE = 50;
/** Rows a filter may judge. The Hub refuses more, and never judges a part of
 * them as if it were all. A page that storage can choose has no such limit. */
const MAX_ITEMS = 10_000;
/** How long the contract keeps ended work in the list. */
const RECENTLY_DONE_MS = 14 * 24 * 60 * 60 * 1_000;

function groupedRow(
  row: ViewerRowUpdate,
  item: WorkItem["item"],
  showState: boolean,
) {
  const state = showState ? trackerState(item) : undefined;
  return {
    ...row,
    ...(item.presence.assignees === "absent"
      ? {}
      : { assignees: [...item.assignees] }),
    ...(state ? { trackerState: state } : {}),
  };
}

function trackerState(item: WorkItem["item"]): string | undefined {
  const name = item.state?.trim();
  if (name && !["open", "reopened"].includes(name.toLowerCase()))
    return [...name].slice(0, 128).join("");
  const { labels } = item;
  if (labels.includes("state:ops-pending")) return "Ops Pending";
  if (labels.includes("state:in-review")) return "In Review";
  if (labels.includes("state:in-progress")) return "In Progress";
  return undefined;
}

/** The attempts of a machine's day on the items listed, and on nothing else:
 * on every candidate when storage selects the page, else on each row kept.
 * Fewer items than the day names means some are hidden from the reader, unless
 * another filter of the request left them out. */
function endedTally(
  ended: EndedWork | undefined,
  onCandidates: boolean,
  narrowed: boolean,
) {
  const short = (items: number) =>
    !narrowed && ended !== undefined && items < ended.attempts.size;
  const counted = { attempts: 0, items: 0 };
  const count = ({ workId }: { readonly workId: string }) => {
    counted.items++;
    counted.attempts += ended?.attempts.get(workId) ?? 0;
  };
  const none = () => undefined;
  return {
    read: ended ? { refs: ended.refs } : {},
    candidate: ended && onCandidates ? count : none,
    listed: ended && !onCandidates ? count : none,
    reply: () =>
      ended && {
        endedAttempts: {
          ...counted,
          ...(ended.partial || short(counted.items)
            ? { partial: true as const }
            : {}),
        },
      },
  };
}

/** Whether a filter leaves out items beyond a machine's day. */
const narrows = ({ repoIds, group, ...others }: Query["filter"] & object) =>
  repoIds !== undefined ||
  group !== undefined ||
  Object.keys(others).some(
    (field) =>
      field !== "includeRecentlyDone" &&
      field !== "endedOn" &&
      field !== "workScope",
  );

/** Whether storage knows all that chooses a page, before it loads a row. */
const selectable = (
  filter: Query["filter"] & object,
  order: readonly WorkOrderTerm[],
) =>
  Object.keys(filter).every(
    (field) => field === "includeRecentlyDone" || field === "endedOn",
  ) && order.every(({ field }) => field !== "driveState");

function selectPage(
  order: readonly WorkOrderTerm[],
  limit: number,
  after?: SortKey,
) {
  return (candidates: readonly WorkCandidate[]) => {
    const rest = candidates
      .map((work) => ({ work, key: sortKey(work, order) }))
      .filter(({ key }) => !after || compareKeys(key, after, order) > 0)
      .sort((a, b) => compareKeys(a.key, b.key, order));
    return {
      page: rest.slice(0, limit).map(({ work }) => work),
      remaining: rest.length,
    };
  };
}

export function createRecoveredWorkList({
  storage,
  repositories,
  cursorKey,
  recoveryEpoch,
  now,
  pickupLabels = [],
  measuredRepositories = repositories,
}: RecoveredWorkListOptions) {
  const { names, nameOf, visible, scope, rowOf } = workRows({
    storage,
    repositories,
  });
  const cursors = viewerCursors(cursorKey);

  function opened(
    sent: string,
    query: string,
    access: ViewerAccess,
  ): ViewerResult<ListCursor> {
    const found = cursors.open("work.list", sent);
    const cursor = found.ok ? (found.value as ListCursor) : undefined;
    const reader = ownerOf(access, recoveryEpoch);
    if (
      !cursor ||
      !sameViewer(cursor.owner, reader) ||
      cursor.owner.epoch !== reader.epoch ||
      cursor.query !== query
    )
      return refuse("cursor-invalid", "This Hub gave no such page cursor.");
    return sameGrant(cursor.owner, reader)
      ? succeed(cursor)
      : refuse("grant-changed", "The grant changed between the pages.");
  }

  /** The items of one machine's ended attempts, before any item is read. A
   * reader without the fleet's figures gets none of them. */
  function endedWork(
    endedOn: NonNullable<NonNullable<Query["filter"]>["endedOn"]>,
    access: ViewerAccess,
    readEnded = storage.endedWork24h,
  ): ViewerResult<EndedWork> {
    if (!readEnded)
      return refuse("invalid-request", "This Hub reads no machine's day.");
    const fleet = wholeFleetAccess(access);
    if (!fleet)
      return refuse("outside-scope", "This grant shows no machine's day.");
    const read = readEnded(
      measurementReader(fleet, measuredRepositories),
      endedOn.hostId,
      endedOn.outcome,
    );
    if (!read.ok)
      return read.code === "grant-stale"
        ? refuse("grant-changed", "The grant changed during the read.")
        : refuse("outside-scope", "This grant shows no machine's day.");
    return succeed({
      attempts: read.attempts,
      partial: read.partial,
      refs: [...read.attempts.keys()].flatMap((id) => sourceItemOf(id) ?? []),
    });
  }

  function planRows(
    { filter = {}, sort, pageCursor, limit = PAGE }: Query,
    order: readonly WorkOrderTerm[],
    access: ViewerAccess,
    nowMs: number,
    outsideProgress: boolean,
    after?: SortKey,
    ended?: EndedWork,
  ) {
    const { repoIds, group, workScope, ...others } = filter;
    const whole = sort || pageCursor || group || Object.keys(others).length;
    const search = searchFilter(others, group !== undefined);
    const searchAll = group !== undefined && search !== undefined;
    const showTrackerState = outsideProgress && group === "outside";
    const canSelect = !searchAll && selectable(others, order);
    // The Hub loads every row to know which ones the page has.
    const judged = Boolean(whole) && !canSelect;
    const tally = endedTally(ended, Boolean(canSelect), narrows(filter));
    const page = selectPage(order, limit, after);
    const linkedRepositories = scope(access);
    const args: Parameters<RecoveredHubStorage["openWorkItems"]> = [
      scope(access, repoIds),
      whole ? MAX_ITEMS : limit,
      filter.includeRecentlyDone ? nowMs - RECENTLY_DONE_MS : undefined,
      search && {
        linkedIssueRepositories:
          others.issueKeys || others.epicIds || group !== undefined
            ? linkedRepositories
            : undefined,
        matches: (
          { partition, repositoryId, ...fields },
          mayHaveLinkedIssues,
        ) =>
          search(
            { ...fields, repoId: nameOf({ partition, repositoryId }) ?? "" },
            mayHaveLinkedIssues,
          ),
      },
      {
        linkedRepositories,
        rejectOverflow: judged,
        ...tally.read,
        ...(others.workflowStates?.every(
          (state) => state === "done" || state === "cancelled",
        )
          ? { endedOnly: true }
          : {}),
        ...(group === undefined
          ? {}
          : {
              groups: {
                selected: group,
                searchAll,
                outsideProgress,
                principalId: access.principalId,
                identities: access.workIdentities ?? [],
                forgeLogins: access,
                everyone: workScope === "everyone",
                repositoryNames: names,
                repositoryNameOf: nameOf,
                pickupLabels,
              },
            }),
        ...(canSelect
          ? {
              select: (candidates: readonly WorkCandidate[]) => {
                candidates.forEach(tally.candidate);
                return page(candidates);
              },
              updatedTimes: order.some(({ field }) => field === "updatedAtMs"),
              pickupPositions: order.some(
                ({ field }) => field === "pickupPosition",
              ),
            }
          : {}),
      },
    ];
    const rows: { row: ViewerRowUpdate; key: SortKey }[] = [];
    const searchCounts = searchAll
      ? { active: 0, pulls: 0, queue: 0, outside: 0 }
      : undefined;
    return {
      args,
      rows,
      searchCounts,
      tally,
      whole: Boolean(whole),
      judged,
      visit(items: WorkItems["items"], links: WorkItems["links"]) {
        for (const work of items) {
          const row = rowOf(work, access, nowMs, "", links?.get(work.workId));
          if (!row || !matches(others, row, work, group !== undefined))
            continue;
          if (searchCounts && work.group) searchCounts[work.group]++;
          if (group !== undefined && !matches({ group }, row, work)) continue;
          tally.listed(work);
          rows.push({
            row:
              group === undefined
                ? row
                : groupedRow(row, work.item, showTrackerState),
            key: sortKey(
              { ...row, pickupPosition: work.order?.pickupPosition ?? null },
              order,
            ),
          });
        }
      },
    };
  }

  function plan(
    query: Query,
    access: ViewerAccess,
    nowMs: number,
    outsideProgress = false,
    readEnded?: ReadEnded,
  ) {
    const { filter = {}, sort, pageCursor, limit = PAGE } = query;
    const order: readonly WorkOrderTerm[] =
      filter.group === "queue"
        ? [{ field: "pickupPosition", direction: "asc" }, ...orderOf(sort)]
        : orderOf(sort);
    const digest = createHash("sha256")
      .update(JSON.stringify([filter, order, outsideProgress]))
      .digest("hex");
    const cursor =
      pageCursor === undefined ? undefined : opened(pageCursor, digest, access);
    if (cursor && !cursor.ok) return cursor;
    const after = cursor?.value.after;
    const ended =
      filter.endedOn && endedWork(filter.endedOn, access, readEnded);
    if (ended && !ended.ok) return ended;
    return succeed({
      work: planRows(
        query,
        order,
        access,
        nowMs,
        outsideProgress,
        after,
        ended?.value,
      ),
      order,
      after,
      limit,
      digest,
      watermark: cursor?.value.watermark,
      outsideProgress,
    });
  }

  function page(
    {
      work,
      order,
      after,
      limit,
      digest,
      watermark: prior,
      outsideProgress,
    }: Extract<ReturnType<typeof plan>, { ok: true }>["value"],
    {
      total: candidates,
      revision,
      remaining,
      groupCounts,
    }: Omit<WorkItems, "items" | "links">,
    access: ViewerAccess,
  ): ViewerResult<WorkPage> {
    if (work.judged && candidates > MAX_ITEMS)
      return refuse("hub-busy", "There is too much work to filter.");
    work.rows.sort((a, b) => compareKeys(a.key, b.key, order));
    const total =
      work.whole && remaining === undefined ? work.rows.length : candidates;
    const rest =
      after && remaining === undefined
        ? work.rows.filter(({ key }) => compareKeys(key, after, order) > 0)
        : work.rows;
    const shown = rest.slice(0, limit);
    const last = shown.at(-1);
    const hasMore = (remaining ?? (after ? rest.length : total)) > limit;
    const watermark = prior ?? revision;
    const counts =
      work.searchCounts && outsideProgress
        ? {
            active: work.searchCounts.active,
            pulls: work.searchCounts.pulls,
            queue: work.searchCounts.queue,
            outsideProgress: work.searchCounts.outside,
          }
        : (work.searchCounts ?? groupCounts);
    return succeed({
      ...(counts ? { groupCounts: counts } : {}),
      ...work.tally.reply(),
      items: shown.map(({ row }): ViewerRowUpdate => row),
      page: {
        limit,
        hasMore,
        nextCursor:
          hasMore && last
            ? cursors.seal("work.list", {
                owner: ownerOf(access, recoveryEpoch),
                query: digest,
                watermark,
                after: last.key,
              } satisfies ListCursor)
            : null,
        watermarkRevision: watermark,
        totalEstimate: total,
      },
    });
  }

  function list(query: Query, access: ViewerAccess): ViewerResult<WorkPage> {
    const wanted = plan(query, access, now());
    if (!wanted.ok) return wanted;
    const { work } = wanted.value;
    const found = storage.openWorkItems(...work.args);
    work.visit(found.items, found.links);
    return page(wanted.value, found, access);
  }

  list.inSlices = async (
    query: Query,
    access: ViewerAccess,
    readViewer: RecoveredHubStorage["readViewer"],
    signal: AbortSignal,
    outsideProgress = false,
    /** Read more about the rows of the page, at the moment they were read. */
    beside?: (
      read: ReadStorage,
      turn: ReadTurn,
      rows: readonly ViewerRowUpdate[],
    ) => Promise<void>,
  ) => {
    let nowMs = 0;
    // A machine's day is a count, and a count goes past nothing.
    const readWork = query.filter?.endedOn
      ? readViewer
      : goingPastDamage(readViewer);
    return await readWork(
      () => (nowMs = now()),
      async (read, turn) => {
        // The day is read at the snapshot and moment of the rows it names.
        const wanted = plan(
          query,
          access,
          nowMs,
          outsideProgress,
          storage.endedWork24h && read.endedWork,
        );
        if (!wanted.ok) return wanted;
        const { work } = wanted.value;
        const position = read.feedPosition(nowMs, visible(access));
        const found = await scanWork(read, turn, work.args, work.visit);
        await turn();
        const shown = page(wanted.value, found, access);
        if (shown.ok) await beside?.(read, turn, shown.value.items);
        return succeed({
          position,
          page: shown,
          repositoryIds: visible(access),
          scopedRepositories: scope(access),
        });
      },
      signal,
    );
  };
  return list;
}
