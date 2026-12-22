import { createHash } from "node:crypto";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage, WorkItem } from "../../storage/index.ts";
import type { ReadTurn } from "../../storage/viewer-read.ts";
import type { WorkGroups } from "../../storage/work-groups.ts";
import type { Delta } from "./feed-batch.ts";
import type { InboxSnapshot } from "./inbox-items.ts";
import { inConflict } from "./merge-facts.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type Storage = Parameters<Parameters<RecoveredHubStorage["readViewer"]>[1]>[0];
export type DashboardReader = ReturnType<typeof dashboardRoster>;

function rosterTargets(
  { active, pulls, queue, openPulls }: WorkGroups,
  inbox: InboxSnapshot | undefined,
  includeMerge: boolean,
  healthIds: () => readonly string[],
) {
  const grouped = new Set([...active.keys(), ...pulls.keys(), ...queue.keys()]);
  const merge = new Set(includeMerge ? openPulls : []);
  const waiting = new Set(inbox?.items.map(({ workId }) => workId));
  const candidates = new Set([
    ...grouped,
    ...merge,
    ...waiting,
    ...(inbox?.candidates?.keys() ?? healthIds()),
  ]);
  return { grouped, merge, waiting, candidates };
}

function visibleInDashboard(
  { grouped, merge, waiting }: ReturnType<typeof rosterTargets>,
  { workId, item }: WorkItem,
  row: ViewerRowUpdate,
  includesInbox: boolean,
  includesHealth: boolean,
) {
  return (
    grouped.has(workId) ||
    waiting.has(workId) ||
    (merge.has(workId) && !inConflict(item)) ||
    (includesInbox && row.blockerKinds?.includes("human-decision")) ||
    (includesHealth && row.approvalAskedAtMs !== undefined)
  );
}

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
    const targets = rosterTargets(groups.value, inbox, includeMerge, () =>
      includeHealth ? storage.inboxCandidateWorkIds(within, nowMs) : [],
    );
    const members = new Set<string>();
    const rows = new Map<string, ViewerRowUpdate>();
    for (const id of targets.candidates) {
      await turn();
      const needsUpdate = !prior?.ids.has(id) || prior.changed.has(id);
      if (targets.grouped.has(id) && !needsUpdate) {
        members.add(id);
        continue;
      }
      const work = inbox?.candidates?.get(id) ?? storage.workItem(id, within);
      if (!work) continue;
      const row = rowOf(work, access, nowMs);
      if (
        !row ||
        !visibleInDashboard(
          targets,
          work,
          row,
          inbox !== undefined,
          includeHealth,
        )
      )
        continue;
      members.add(id);
      if (needsUpdate) rows.set(id, row);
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

const rosterKeys = (ids: Iterable<string>) =>
  [...ids].sort((a, b) => a.localeCompare(b, "en"));

const rosterStamp = (keys: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(keys)).digest("base64url");

/** Rebuild a compact roster lost on restart or eviction. A matching stamp
 * lets the viewer resume from its own position, including changed rows. */
export function resumeDashboardRoster(
  expected: string,
  next: Awaited<ReturnType<DashboardReader>>,
  changed: ReadonlyMap<string, unknown>,
) {
  if (rosterStamp(rosterKeys(next.members)) !== expected) return undefined;
  const deltas: Delta[] = [];
  for (const [id, row] of next.rows) {
    if (changed.has(id)) deltas.push({ row });
  }
  return { deltas, roster: next.members };
}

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
