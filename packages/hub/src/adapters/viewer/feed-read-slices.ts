import type { ViewerSnapshotRequest } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type {
  FeedChanges,
  FeedPosition,
  RecoveredHubStorage,
} from "../../storage/index.ts";
import type { ReadTurn } from "../../storage/viewer-read.ts";
import { type CursorOwner, sameGrant, sameViewer } from "./cursor.ts";
import {
  type DashboardReader,
  diffDashboardRoster,
  resumeDashboardRoster,
} from "./dashboard-roster.ts";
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
  repositoryIds: readonly string[],
  [workId, left]: readonly [string, readonly string[]],
  nowMs: number,
): Delta | undefined {
  const work = readWork(workId, repositoryIds);
  const row =
    work && shownIn(query, work) ? project(work, access, nowMs) : undefined;
  if (row) return { row };
  return couldShow(query, workId) &&
    (work || left.some((id) => repositoryIds.includes(id)))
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

async function readDashboardChanges(
  dashboard: DashboardRead,
  {
    view,
    turn,
    access,
    scoped,
    repositoryIds,
    query,
    changed,
    moment,
    empty,
    readInbox,
  }: {
    readonly view: ReadStore;
    readonly turn: ReadTurn;
    readonly access: FeedAccess;
    readonly scoped: readonly string[];
    readonly repositoryIds: readonly string[];
    readonly query: FeedQuery;
    readonly changed: FeedChanges;
    readonly moment: number;
    readonly empty: PreparedChanges;
    readonly readInbox: () => Promise<InboxSnapshot>;
  },
): Promise<PreparedChanges> {
  const inbox = query.views.includes("inbox") ? await readInbox() : undefined;
  const next = await dashboard.read(
    view,
    turn,
    access,
    scoped,
    repositoryIds,
    inbox,
    query.views.includes("merge"),
    query.views.includes("health"),
    moment,
    dashboard.previous
      ? { ids: dashboard.previous, changed: changed.work }
      : undefined,
  );
  const delta = dashboard.previous
    ? diffDashboardRoster(dashboard.previous, next)
    : resumeDashboardRoster(dashboard.stamp, next, changed.work);
  if (!delta || delta.deltas.length > MAX_CHANGES) return empty;
  return { ...empty, found: { ...changed, nowMs: moment, ...delta }, inbox };
}

export function readChangesInSlices({
  storage,
  now,
  repositories,
  repositoryIds,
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
  readonly scoped: readonly string[];
  readonly query: FeedQuery;
  readonly dashboard?: DashboardRead;
  readonly access: FeedAccess;
  readonly owner: CursorOwner;
  readonly cursorPosition: FeedPosition;
  readonly options: PrepareOptions;
  readonly signal: AbortSignal;
}) {
  const prior = options.reuse;
  let moment = 0;
  return storage.readViewer(
    () => {
      const nowMs = now();
      const current = storage.feedPosition(nowMs, repositoryIds);
      moment =
        prior && inboxAt(prior, current, owner) ? prior.position.atMs : nowMs;
      return moment;
    },
    async (view, turn): Promise<PreparedChanges> => {
      const position = view.feedPosition(moment, repositoryIds);
      const empty = { found: undefined, position, owner };
      if (view.feedPurgeChanged(cursorPosition, repositoryIds)) return empty;
      if (dashboard && inboxAt(prior, position, owner) && prior?.found)
        return prior;
      const changed = await view.feedChangesInSlices(
        turn,
        options.since ?? cursorPosition,
        moment,
        repositoryIds,
        access.workRounds,
      );
      if (!changed) return empty;
      const deltas: Delta[] = [];
      const readInbox = async () =>
        inboxAt(prior, position, owner) ||
        (await createInboxItems({
          storage: view,
          repositories,
        }).itemsInSlices(
          turn,
          access,
          scoped,
          moment,
          dashboard !== undefined,
        ));
      if (dashboard)
        return readDashboardChanges(dashboard, {
          view,
          turn,
          access,
          scoped,
          repositoryIds,
          query,
          changed,
          moment,
          empty,
          readInbox,
        });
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
