import type { ViewerSnapshotRequest } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { FeedPosition, RecoveredHubStorage } from "../../storage/index.ts";
import { type ReadTurn, goingPastDamage } from "../../storage/viewer-read.ts";
import {
  type WorkRepository,
  workRepositoryMatches,
} from "../../storage/work-repositories.ts";
import { type CursorOwner, sameGrant, sameViewer } from "./cursor.ts";
import { dashboardRows, diffDashboardRoster } from "./dashboard-roster.ts";
import {
  dashboardChangesSince,
  type DashboardReader,
} from "./dashboard-state.ts";
import type { Delta } from "./feed-batch.ts";
import { createInboxItems, type InboxSnapshot } from "./inbox-items.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";
import { shownIn } from "./work-snapshot.ts";

type ReadStore = Parameters<
  Parameters<RecoveredHubStorage["readViewer"]>[1]
>[0];

interface DashboardRead {
  readonly read: DashboardReader;
  readonly stamp: string;
  readonly previous: ReadonlySet<string> | undefined;
}

export type FeedAccess = ViewerAccess & {
  readonly workRounds?: boolean | undefined;
  readonly activeWork?: boolean | undefined;
  readonly inboxReplaced?: boolean | undefined;
};
export interface FeedQuery {
  readonly views: readonly ViewerSnapshotRequest["payload"]["views"][number][];
  readonly repoId: string | null;
  readonly activeWork?: boolean;
}
export const queryOf = (
  { views, repoFilter }: ViewerSnapshotRequest["payload"],
  activeWork = false,
): FeedQuery => ({
  ...(activeWork && views.includes("work") ? { activeWork } : {}),
  views: [...new Set(views)].sort((a, b) => a.localeCompare(b)),
  repoId: repoFilter ?? null,
});

export interface FeedRead {
  readonly nowMs: number;
  readonly position: FeedPosition;
  readonly deltas: readonly Delta[];
  readonly canWait: boolean;
  readonly roster?: ReadonlySet<string>;
}
export interface PreparedChanges {
  readonly found: FeedRead | undefined;
  readonly position: FeedPosition;
  readonly inbox?: InboxSnapshot | undefined;
  readonly owner: CursorOwner;
}
export interface PrepareOptions {
  readonly quiet?: boolean;
  readonly since?: FeedPosition;
  readonly reuse?: PreparedChanges;
}
/** Changes one cursor may reach over. Larger answers start a new snapshot. */
export const MAX_CHANGES = 2_000;

/** Whether these views may ever have had a row for the work. */
const couldShow = ({ views }: FeedQuery, workId: string) =>
  views.includes("work") ||
  (views.includes("merge") && workId.startsWith("pull:"));

export function feedDelta(
  readWork: RecoveredHubStorage["workItem"],
  project: ReturnType<typeof workRows>["rowOf"],
  access: ViewerAccess,
  query: FeedQuery,
  repositoryIds: readonly WorkRepository[],
  [workId, left]: readonly [string, readonly string[]],
  nowMs: number,
): Delta | undefined {
  const work = readWork(workId, repositoryIds);
  const row =
    work && shownIn(query, work) ? project(work, access, nowMs) : undefined;
  if (row) return { row };
  return couldShow(query, workId) &&
    (work ||
      left.some((id) => workRepositoryMatches(repositoryIds, workId, id)))
    ? { gone: workId }
    : undefined;
}

function inboxAt(
  prior: PreparedChanges | undefined,
  position: FeedPosition,
  owner: CursorOwner,
) {
  return (
    prior &&
    sameViewer(prior.owner, owner) &&
    sameGrant(prior.owner, owner) &&
    prior.owner.epoch === owner.epoch &&
    prior.position.serial === position.serial &&
    prior.position.purgeStamp === position.purgeStamp &&
    prior.inbox
  );
}

export function readChangesInSlices({
  storage,
  now,
  repositories,
  repositoryIds,
  linked = repositoryIds,
  scoped,
  query,
  dashboard,
  access,
  owner,
  cursorPosition,
  options,
  signal,
}: {
  readonly storage: Pick<RecoveredHubStorage, "feedPosition" | "readViewer">;
  readonly now: () => number;
  readonly repositories: readonly BoundRepository[];
  readonly repositoryIds: readonly string[];
  readonly linked?: readonly WorkRepository[];
  readonly scoped: readonly WorkRepository[];
  readonly query: FeedQuery;
  readonly dashboard?: DashboardRead;
  readonly access: FeedAccess;
  readonly owner: CursorOwner;
  readonly cursorPosition: FeedPosition;
  readonly options: PrepareOptions;
  readonly signal: AbortSignal;
}) {
  const prior = options.reuse;
  const since = options.since ?? cursorPosition;

  async function readCompact(
    dashboard: DashboardRead,
    view: ReadStore,
    turn: ReadTurn,
    position: FeedPosition,
  ): Promise<PreparedChanges> {
    const empty = { found: undefined, position, owner };
    const state = await dashboard.read(
      view,
      turn,
      access,
      scoped,
      linked,
      query,
      position,
    );
    const changed = await dashboardChangesSince(
      state,
      view,
      turn,
      since,
      linked,
      access.workRounds,
    );
    if (!changed) return empty;
    const { members, inbox } = state;
    const delta = await diffDashboardRoster(
      dashboard.previous,
      dashboard.stamp,
      members,
      changed.work,
      dashboardRows(
        view,
        turn,
        repositories,
        access,
        scoped,
        inbox.candidates,
        state.position.atMs,
        state.projectedRows,
      ),
    );
    if (!delta || delta.deltas.length > MAX_CHANGES) return empty;
    return {
      ...empty,
      found: { ...changed, nowMs: position.atMs, ...delta },
      inbox,
    };
  }

  let moment = 0;
  const readViewer = query.views.includes("work")
    ? goingPastDamage(storage.readViewer)
    : storage.readViewer;
  return readViewer(
    () => {
      moment = now();
      if (
        !dashboard &&
        prior &&
        inboxAt(prior, storage.feedPosition(moment, repositoryIds), owner)
      )
        moment = prior.position.atMs;
      return moment;
    },
    async (view, turn): Promise<PreparedChanges> => {
      const position = view.feedPosition(moment, repositoryIds);
      const empty = { found: undefined, position, owner };
      if (position.purgeStamp !== cursorPosition.purgeStamp) return empty;
      if (dashboard) return readCompact(dashboard, view, turn, position);
      const changed = await view.feedChangesInSlices(
        turn,
        since,
        moment,
        linked,
        access.workRounds,
      );
      if (!changed) return empty;
      const deltas: Delta[] = [];
      const readInbox = async () =>
        inboxAt(prior, position, owner) ||
        (await createInboxItems({
          storage: view,
          repositories,
        }).itemsInSlices(turn, access, scoped, moment));
      const project = workRows({ storage: view, repositories }).rowOf;
      for (const entry of changed.work) {
        await turn();
        const delta = feedDelta(
          view.workItem,
          project,
          access,
          query,
          scoped,
          entry,
          moment,
        );
        if (delta) deltas.push(delta);
        if (deltas.length > MAX_CHANGES) return empty;
      }
      const found = { ...changed, nowMs: moment, deltas };
      const inbox =
        query.views.includes("inbox") &&
        !(options.quiet && deltas.length && !found.canWait)
          ? await readInbox()
          : undefined;
      return { found, position, inbox, owner };
    },
    signal,
  );
}
