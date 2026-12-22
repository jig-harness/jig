// Scope: `work.list` over the recovered storage. The viewer's repositories are
// settled before anything is read, so a hidden item is in no page and no count.
// A cursor serves only the viewer, the grant and the query it was made for.
import { createHash } from "node:crypto";
import type {
  ViewerRowUpdate,
  WorkListReply,
  WorkListRequest,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage, WorkItems } from "../../storage/index.ts";
import { scanWork } from "../../storage/viewer-read.ts";
import type { WorkCandidate } from "../../storage/work-items.ts";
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
  sortKey,
} from "./work-query.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type Query = WorkListRequest["payload"];
export type WorkPage = Pick<WorkListReply["payload"], "items" | "page">;

export interface RecoveredWorkListOptions {
  readonly storage: Pick<RecoveredHubStorage, "openWorkItems" | "linkedItems">;
  readonly repositories: readonly BoundRepository[];
  /** A secret of this Hub instance for nothing but cursors. */
  readonly cursorKey: Uint8Array;
  /** A restore raises it, which ends every cursor made before. */
  readonly recoveryEpoch: number;
  readonly now: () => number;
}

interface ListCursor {
  readonly owner: CursorOwner;
  readonly query: string;
  readonly watermark: number;
  /** The last row of the page before. */
  readonly after: SortKey;
}

const PAGE = 50;
/** Items one filter or order may read. The Hub refuses more, and never judges
 * a part of them as if it were all. */
const MAX_ITEMS = 10_000;
/** How long the contract keeps ended work in the list. */
const RECENTLY_DONE_MS = 14 * 24 * 60 * 60 * 1_000;

function selectPage(
  order: readonly WorkListSortSpec[],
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
}: RecoveredWorkListOptions) {
  const { names, visible, rowOf } = workRows({ storage, repositories });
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

  function planRows(
    { filter = {}, sort, pageCursor, limit = PAGE }: Query,
    order: readonly WorkListSortSpec[],
    access: ViewerAccess,
    nowMs: number,
    after?: SortKey,
  ) {
    const { repoIds, ...others } = filter;
    const whole = sort || pageCursor || Object.keys(others).length;
    const search = searchFilter(others);
    const canSelect =
      whole &&
      Object.keys(others).every((field) => field === "includeRecentlyDone") &&
      order.every(({ field }) => field !== "driveState");
    const args: Parameters<RecoveredHubStorage["openWorkItems"]> = [
      visible(access, repoIds),
      whole ? MAX_ITEMS : limit,
      filter.includeRecentlyDone ? nowMs - RECENTLY_DONE_MS : undefined,
      search && {
        linkedIssueRepositories:
          others.issueKeys || others.epicIds ? visible(access) : undefined,
        matches: ({ repositoryId, ...fields }, mayHaveLinkedIssues) =>
          search(
            { ...fields, repoId: names.get(repositoryId) ?? "" },
            mayHaveLinkedIssues,
          ),
      },
      {
        linkedRepositories: visible(access),
        rejectOverflow: !!whole,
        ...(canSelect
          ? {
              select: selectPage(order, limit, after),
              updatedTimes: order.some(({ field }) => field === "updatedAtMs"),
            }
          : {}),
      },
    ];
    const rows: { row: ViewerRowUpdate; key: SortKey }[] = [];
    return {
      args,
      rows,
      whole: Boolean(whole),
      visit(items: WorkItems["items"], links: WorkItems["links"]) {
        for (const work of items) {
          const row = rowOf(work, access, nowMs, "", links?.get(work.workId));
          if (row && matches(others, row, work))
            rows.push({ row, key: sortKey(row, order) });
        }
      },
    };
  }

  function plan(query: Query, access: ViewerAccess, nowMs: number) {
    const { filter = {}, sort, pageCursor, limit = PAGE } = query;
    const order = orderOf(sort);
    const digest = createHash("sha256")
      .update(JSON.stringify([filter, order]))
      .digest("hex");
    const cursor =
      pageCursor === undefined ? undefined : opened(pageCursor, digest, access);
    if (cursor && !cursor.ok) return cursor;
    const after = cursor?.value.after;
    return succeed({
      work: planRows(query, order, access, nowMs, after),
      order,
      after,
      limit,
      digest,
      watermark: cursor?.value.watermark,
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
    }: Extract<ReturnType<typeof plan>, { ok: true }>["value"],
    {
      total: candidates,
      revision,
      remaining,
    }: Omit<WorkItems, "items" | "links">,
    access: ViewerAccess,
  ): ViewerResult<WorkPage> {
    if (work.whole && candidates > MAX_ITEMS)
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
    return succeed({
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
  ) => {
    let nowMs = 0;
    return await readViewer(
      () => (nowMs = now()),
      async (read, turn) => {
        const wanted = plan(query, access, nowMs);
        if (!wanted.ok) return wanted;
        const { work } = wanted.value;
        const position = read.feedPosition(nowMs, visible(access));
        const found = await scanWork(read, turn, work.args, work.visit);
        await turn();
        return succeed({
          position,
          page: page(wanted.value, found, access),
          repositoryIds: visible(access),
        });
      },
      signal,
    );
  };
  return list;
}
