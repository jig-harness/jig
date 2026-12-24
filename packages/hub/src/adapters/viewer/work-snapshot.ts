import type {
  ViewerRowUpdate,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import { refuse, succeed } from "../../core/viewer/ports.ts";
import type { ViewerAccess, ViewerResult } from "../../core/viewer/ports.ts";
import type {
  LinkedItems,
  RecoveredHubStorage,
  SnapshotKey,
  SnapshotRow,
  WorkItem,
  WorkItems,
} from "../../storage/index.ts";
import type { SnapshotContent } from "../../storage/feed.ts";
import { type ReadTurn, scanWork } from "../../storage/viewer-read.ts";
import type { WorkRepository } from "../../storage/work-repositories.ts";
import { createInboxItems, inboxStampOf } from "./inbox-items.ts";
import { dashboardRows } from "./dashboard-roster.ts";
import type { DashboardReader } from "./dashboard-state.ts";
import type { FeedQuery } from "./feed-read-slices.ts";
import { inConflict, isOpenPull } from "./merge-facts.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";
import { withReviewRounds } from "../../viewer/work-rounds.ts";

type Views = {
  readonly views: readonly ViewerSnapshotRequest["payload"]["views"][number][];
};

/** Work shows all open items. Merge leaves confirmed conflicts in Work. */
export const shownIn = ({ views }: Views, { item, open }: WorkItem) =>
  open &&
  (views.includes("work") ||
    (views.includes("merge") && isOpenPull(item) && !inConflict(item)));

export function snapshotRows(
  found: Pick<WorkItems, "items" | "links">,
  access: ViewerAccess,
  query: Views,
  nowMs: number,
  rowOf: ReturnType<typeof workRows>["rowOf"],
): ViewerRowUpdate[] {
  return found.items
    .filter((work) => shownIn(query, work))
    .map((work) =>
      rowOf(work, access, nowMs, "", found.links?.get(work.workId)),
    )
    .filter((row) => row !== undefined);
}

const rowSort = (row: ViewerRowUpdate) =>
  String(Number.MAX_SAFE_INTEGER - row.updatedAtMs).padStart(16, "0");

/** Rows as a snapshot keeps them, in the order its pages read them. */
export function storedRows(rows: readonly ViewerRowUpdate[]): SnapshotRow[] {
  return rows.map((row) => ({
    sort: rowSort(row),
    workId: row.workId,
    body: JSON.stringify(row),
  }));
}

type Storage = Pick<
  RecoveredHubStorage,
  "snapshotWork" | "keepSnapshot" | "feedPurgeChanged" | "workLeftSince"
>;

/** Bound snapshot work across simultaneous viewers. A copied snapshot gets
 * its read position when it reaches the front of the queue. */
export function queueWorkSnapshots() {
  let turn = Promise.resolve();
  return <T>(copy: () => Promise<T>): Promise<T> => {
    const pending = turn.then(() => setImmediate()).then(copy);
    turn = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };
}

export async function keepWorkSnapshot({
  storage,
  key,
  content,
  within,
  linked = content.repositoryIds,
  maxRows,
  now,
  rowsOf,
}: {
  readonly storage: Storage;
  readonly key: SnapshotKey;
  readonly content: Omit<SnapshotContent, "rows">;
  readonly within: readonly WorkRepository[];
  readonly linked?: readonly WorkRepository[];
  readonly maxRows: number;
  readonly now: () => number;
  readonly rowsOf: (
    items: readonly WorkItem[],
    links: ReadonlyMap<string, LinkedItems> | undefined,
  ) => readonly ViewerRowUpdate[];
}) {
  const { position } = content;
  const rows: ViewerRowUpdate[] = [];
  const complete = await storage.snapshotWork(
    within,
    linked,
    position.atMs,
    maxRows,
    (items, links) => rows.push(...rowsOf(items, links)),
  );
  if (!complete) return refuse("hub-busy", "The snapshot has too many rows.");
  return persistWorkSnapshot(
    storage,
    key,
    { ...content, rows: storedRows(rows) },
    now(),
  );
}

export async function persistWorkSnapshot(
  storage: Pick<Storage, "keepSnapshot" | "feedPurgeChanged" | "workLeftSince">,
  key: SnapshotKey,
  content: SnapshotContent,
  nowMs: number,
) {
  const kept = await storage.keepSnapshot(key, nowMs, () => {
    return workSnapshotChanged(storage, content) ? undefined : content;
  });
  if (!kept.ok)
    return kept.code === "busy"
      ? refuse("hub-busy", "The Hub database is locked.")
      : refuse("recovery-paused", "The Hub could not keep the snapshot.");
  return kept.value === undefined
    ? refuse("hub-busy", "The work changed while the Hub copied the snapshot.")
    : succeed(kept.value);
}

export function workSnapshotChanged(
  storage: Pick<Storage, "feedPurgeChanged" | "workLeftSince">,
  {
    position,
    repositoryIds,
  }: Pick<SnapshotContent, "position" | "repositoryIds">,
) {
  return (
    storage.feedPurgeChanged(position, repositoryIds) ||
    storage.workLeftSince(position.serial, repositoryIds)
  );
}

/** A single compact reply can confirm the whole view at its read position. */
export function confirmActiveSnapshot<T extends object>(
  snapshot: ViewerResult<T>,
  active: boolean | undefined,
  current: () => boolean,
) {
  return active && current() && snapshot.ok
    ? succeed({ ...snapshot.value, currentActiveWork: true as const })
    : snapshot;
}

/** Bound the number of rows between checkpoints in the pinned read. */
async function snapshotRoundsInSlices(
  read: Pick<RecoveredHubStorage, "rowRounds">,
  turn: ReadTurn,
  repositories: readonly BoundRepository[],
  access: ViewerAccess,
  rows: readonly ViewerRowUpdate[],
): Promise<ViewerRowUpdate[]> {
  const size = 200;
  const measured: ViewerRowUpdate[] = [];
  for (let start = 0; start < rows.length; start += size) {
    await turn();
    const slice = rows.slice(start, start + size);
    measured.push(...withReviewRounds(read, repositories, access, slice, true));
  }
  return measured;
}

type SnapshotRead = SnapshotContent & {
  readonly activeUntil: number | undefined;
};

export function readWorkSnapshot(
  storage: Pick<RecoveredHubStorage, "readViewer">,
  repositories: readonly BoundRepository[],
  view: FeedQuery,
  access: ViewerAccess,
  within: readonly WorkRepository[],
  repositoryIds: readonly string[],
  maxRows: number,
  moment: () => number,
  signal: AbortSignal,
  dashboard?: DashboardReader,
  includeRounds = false,
  linked: readonly WorkRepository[] = repositoryIds,
) {
  let nowMs = 0;
  return storage.readViewer(
    () => (nowMs = moment()),
    async (read, turn): Promise<SnapshotRead | undefined> => {
      const position = read.feedPosition(nowMs, repositoryIds);
      const active = await dashboard?.(
        read,
        turn,
        access,
        within,
        linked,
        view,
        position,
      );
      const inbox = view.views.includes("inbox")
        ? (active?.inbox ??
          (await createInboxItems({
            storage: read,
            repositories,
          }).itemsInSlices(turn, access, within, nowMs)))
        : undefined;
      let rows: ViewerRowUpdate[] = [];
      if (active) {
        if (active.members.size > maxRows) return undefined;
        const project = dashboardRows(
          read,
          turn,
          repositories,
          access,
          within,
          active.inbox.candidates,
          nowMs,
        );
        rows = await project(active.members);
        rows.sort(
          (a, b) =>
            rowSort(a).localeCompare(rowSort(b)) ||
            (a.workId < b.workId ? -1 : 1),
        );
      } else if (view.views.includes("work") || view.views.includes("merge")) {
        await turn(true);
        const { rowOf } = workRows({ storage: read, repositories });
        const mergeOnly = !view.views.includes("work");
        const { total } = await scanWork(
          read,
          turn,
          [
            within,
            maxRows,
            undefined,
            undefined,
            {
              linkedRepositories: linked,
              rejectOverflow: true,
              ...(mergeOnly
                ? {
                    select: (candidates) => ({
                      page: candidates.filter(({ workId }) =>
                        workId.startsWith("pull:"),
                      ),
                      remaining: 0,
                    }),
                  }
                : {}),
            },
          ],
          (items, links) =>
            rows.push(
              ...snapshotRows(
                { items, ...(links ? { links } : {}) },
                access,
                view,
                nowMs,
                rowOf,
              ),
            ),
        );
        if (total > maxRows) return undefined;
      }
      if (includeRounds)
        rows = await snapshotRoundsInSlices(
          read,
          turn,
          repositories,
          access,
          rows,
        );
      return {
        position,
        repositoryIds,
        rows: storedRows(rows),
        activeUntil: active?.deadline,
        ...(inbox
          ? {
              inbox: inbox.items,
              inboxStamp: inboxStampOf(inbox.items),
              inboxTruncated: inbox.truncated,
            }
          : {}),
      };
    },
    signal,
  );
}
import { setImmediate } from "node:timers/promises";
