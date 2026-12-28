import { createHash } from "node:crypto";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage, WorkItem } from "../../storage/index.ts";
import type { ReadTurn } from "../../storage/viewer-read.ts";
import type { WorkRepository } from "../../storage/work-repositories.ts";
import type { Delta } from "./feed-batch.ts";
import { prepareFrom } from "../../storage/prepare-items.ts";
import { sliceWorkRead } from "../../storage/work-read-rows.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type Storage = Parameters<Parameters<RecoveredHubStorage["readViewer"]>[1]>[0];

export function dashboardRows(
  storage: Storage,
  turn: ReadTurn,
  repositories: readonly BoundRepository[],
  access: ViewerAccess,
  scoped: readonly WorkRepository[],
  candidates: ReadonlyMap<string, WorkItem | undefined> | undefined,
  atMs: number,
  projected?: Map<string, ViewerRowUpdate | null>,
) {
  const { rowOf } = workRows({ storage, repositories });
  return async (ids: Iterable<string>): Promise<ViewerRowUpdate[]> => {
    const rows: ViewerRowUpdate[] = [];
    const asked = [...ids];
    const missing = asked.filter((id) => !projected?.has(id));
    let loaded = 0;
    for (const id of asked) {
      const saved = projected?.get(id);
      if (saved !== undefined) {
        if (saved) rows.push(saved);
        continue;
      }
      await sliceWorkRead(prepareFrom(storage, missing, loaded++), turn);
      await turn();
      const work = candidates?.get(id) ?? storage.listedItem(id, scoped);
      const row = work && rowOf(work, access, atMs);
      // A repair is no decision, so nothing would end a kept row of damage.
      if (projected && projected.size < 128 && !work?.unreadable)
        projected.set(id, row ?? null);
      if (row) rows.push(row);
    }
    return rows;
  };
}

function membershipChanges(
  previous: ReadonlySet<string>,
  members: ReadonlySet<string>,
) {
  const removed: Delta[] = [];
  const added: string[] = [];
  for (const id of previous) if (!members.has(id)) removed.push({ gone: id });
  for (const id of members) if (!previous.has(id)) added.push(id);
  return { removed, added };
}

/** Compute only a cursor's own changes against the shared current membership. */
export async function diffDashboardRoster(
  previous: ReadonlySet<string> | undefined,
  expected: string,
  members: ReadonlySet<string>,
  changed: ReadonlyMap<string, unknown>,
  rows: ReturnType<typeof dashboardRows>,
) {
  if (!previous && rosterStamp(rosterKeys(members)) !== expected)
    return undefined;
  const { removed: deltas, added } = previous
    ? membershipChanges(previous, members)
    : { removed: [], added: [] };
  const updated = new Set([...changed.keys()].filter((id) => members.has(id)));
  for (const id of added) updated.add(id);
  const membershipChanged = !previous || added.length > 0 || deltas.length > 0;
  for (const row of await rows(updated)) deltas.push({ row });
  return { deltas, ...(membershipChanged ? { roster: members } : {}) };
}

const rosterKeys = (ids: Iterable<string>) =>
  [...ids].sort((a, b) => a.localeCompare(b, "en"));

const rosterStamp = (keys: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(keys)).digest("base64url");

/** A signed cursor names its small roster. If the hub no longer has the
 * roster, it can recover it when the same members are still active. */
export function dashboardRosters() {
  const saved = new Map<string, ReadonlySet<string>>();
  const maxRosters = 512;
  const maxIds = 64_000;
  let size = 0;
  return {
    get(stamp: string) {
      const current = saved.get(stamp);
      if (current) {
        saved.delete(stamp);
        saved.set(stamp, current);
      }
      return current;
    },
    advance(
      ids: ReadonlySet<string> | undefined,
      previous: string | undefined,
    ) {
      return ids ? this.remember(ids) : previous;
    },
    remember(ids: Iterable<string>): string {
      const keys = rosterKeys(ids);
      const stamp = rosterStamp(keys);
      size -= saved.get(stamp)?.size ?? 0;
      saved.delete(stamp);
      saved.set(stamp, new Set(keys));
      size += keys.length;
      // The newest one stays whatever its size: a snapshot in parts needs it.
      while (saved.size > 1 && (saved.size > maxRosters || size > maxIds)) {
        const oldest = saved.entries().next();
        if (oldest.done) break;
        const [key, entries] = oldest.value;
        saved.delete(key);
        size -= entries.size;
      }
      return stamp;
    },
  };
}
