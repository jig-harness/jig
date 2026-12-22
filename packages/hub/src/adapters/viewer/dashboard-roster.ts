import { createHash } from "node:crypto";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../../storage/index.ts";
import type { ReadTurn } from "../../storage/viewer-read.ts";
import type { Delta } from "./feed-batch.ts";
import type { InboxSnapshot } from "./inbox-items.ts";
import { inConflict } from "./merge-facts.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type Storage = Parameters<Parameters<RecoveredHubStorage["readViewer"]>[1]>[0];
export type DashboardReader = ReturnType<typeof dashboardRoster>;

/** Read the same groups as Work. Merge and the Inbox also stand on their own
 * facts, so an item can be needed there even when Work does not count it. */
export function dashboardRoster(
  repositories: readonly BoundRepository[],
  pickupLabels: readonly string[],
) {
  return async (
    storage: Storage,
    turn: ReadTurn,
    access: ViewerAccess,
    within: readonly string[],
    visible: readonly string[],
    inbox: InboxSnapshot | undefined,
    includeMerge: boolean,
    includeHealth: boolean,
    nowMs: number,
    prior?: {
      readonly ids: ReadonlySet<string>;
      readonly changed: ReadonlyMap<string, unknown>;
    },
  ) => {
    const { names, rowOf } = workRows({ storage, repositories });
    const read = storage.dashboardGroups(within, visible, {
      principalId: access.principalId,
      identities: access.workIdentities ?? [],
      forgeLogins: access,
      everyone: false,
      repositoryNames: names,
      pickupLabels,
    });
    let groups = read.next();
    while (!groups.done) {
      await turn();
      groups = read.next();
    }
    const { active, pulls, queue, openPulls } = groups.value;
    const ids = new Set([...active.keys(), ...pulls.keys(), ...queue.keys()]);
    const inboxIds = new Set(inbox?.items.map(({ workId }) => workId));
    const members = new Set<string>();
    const rows = new Map<string, ViewerRowUpdate>();
    const check = new Set([
      ...ids,
      ...(includeMerge ? openPulls : []),
      ...inboxIds,
      ...(inbox?.candidates?.keys() ??
        (includeHealth ? storage.inboxCandidateWorkIds(within, nowMs) : [])),
    ]);
    const mergeIds = new Set(includeMerge ? openPulls : []);
    for (const id of check) {
      await turn();
      if (ids.has(id) && prior?.ids.has(id) && !prior.changed.has(id)) {
        members.add(id);
        continue;
      }
      const work = inbox?.candidates?.get(id) ?? storage.workItem(id, within);
      if (!work) continue;
      const row = rowOf(work, access, nowMs);
      if (
        row &&
        (ids.has(id) ||
          inboxIds.has(id) ||
          (mergeIds.has(id) && !inConflict(work.item)) ||
          (inbox && row.blockerKinds?.includes("human-decision")) ||
          (includeHealth && row.approvalAskedAtMs !== undefined))
      ) {
        members.add(id);
        if (!prior?.ids.has(id) || prior.changed.has(id)) rows.set(id, row);
      }
    }
    return { members, rows };
  };
}

export function diffDashboardRoster(
  previous: ReadonlySet<string>,
  next: Awaited<ReturnType<DashboardReader>>,
) {
  const deltas: Delta[] = [];
  for (const id of previous)
    if (!next.members.has(id)) deltas.push({ gone: id });
  for (const row of next.rows.values()) deltas.push({ row });
  const changed =
    next.members.size !== previous.size ||
    deltas.some((delta) => "gone" in delta);
  return { deltas, ...(changed ? { roster: next.members } : {}) };
}

/** A signed cursor names its small roster. If the hub no longer has the
 * roster, it asks the browser for a fresh snapshot. */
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
      const keys = [...ids].sort();
      const stamp = createHash("sha256")
        .update(JSON.stringify(keys))
        .digest("base64url");
      size -= saved.get(stamp)?.size ?? 0;
      saved.delete(stamp);
      saved.set(stamp, new Set(keys));
      size += keys.length;
      while (saved.size > maxRosters || size > maxIds) {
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
