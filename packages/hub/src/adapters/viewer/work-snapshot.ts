import type { ViewerSnapshotRequest } from "@jig/protocol/contract";
import { refuse, succeed } from "../../core/viewer/ports.ts";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type {
  LinkedItems,
  RecoveredHubStorage,
  SnapshotKey,
  SnapshotRow,
  WorkItem,
  WorkItems,
} from "../../storage/index.ts";
import type { SnapshotContent } from "../../storage/feed.ts";
import { inConflict, isOpenPull } from "./merge-facts.ts";
import type { workRows } from "./work-rows.ts";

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
): SnapshotRow[] {
  return found.items
    .filter((work) => shownIn(query, work))
    .map((work) =>
      rowOf(work, access, nowMs, "", found.links?.get(work.workId)),
    )
    .filter((row) => row !== undefined)
    .map((row) => ({
      sort: String(Number.MAX_SAFE_INTEGER - row.updatedAtMs).padStart(16, "0"),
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
  maxRows,
  now,
  rowsOf,
}: {
  readonly storage: Storage;
  readonly key: SnapshotKey;
  readonly content: Omit<SnapshotContent, "rows">;
  readonly within: readonly string[];
  readonly maxRows: number;
  readonly now: () => number;
  readonly rowsOf: (
    items: readonly WorkItem[],
    links: ReadonlyMap<string, LinkedItems> | undefined,
  ) => readonly SnapshotRow[];
}) {
  const { position, repositoryIds } = content;
  const rows: SnapshotRow[] = [];
  const complete = await storage.snapshotWork(
    within,
    repositoryIds,
    position.atMs,
    maxRows,
    (items, links) => rows.push(...rowsOf(items, links)),
  );
  if (!complete) return refuse("hub-busy", "The snapshot has too many rows.");
  const kept = await storage.keepSnapshot(key, now(), () => {
    if (
      storage.feedPurgeChanged(position, repositoryIds) ||
      storage.workLeftSince(position.serial, repositoryIds)
    )
      return undefined;
    return { ...content, rows };
  });
  if (!kept.ok)
    return kept.code === "busy"
      ? refuse("hub-busy", "The Hub database is locked.")
      : refuse("recovery-paused", "The Hub could not keep the snapshot.");
  return kept.value === undefined
    ? refuse("hub-busy", "The work changed while the Hub copied the snapshot.")
    : succeed(kept.value);
}
import { setImmediate } from "node:timers/promises";
