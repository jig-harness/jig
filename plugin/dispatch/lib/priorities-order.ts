/**
 * The pickups' start order under the host's `priorities.enforce` opt-in
 * ([design](../../../design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist)):
 * each start the host's capacity allows goes to the pickup the ranking puts
 * first. The order is the shortlist's eligible positions, then the
 * unallocated work in the ranking's order, then any other pickup the ranking
 * did not place, in the plan's order. A pickup whose lane a weight of 0 took
 * out of rotation is withheld and reported, so a paused lane starts nothing.
 *
 * The order only says which work is owed the next start: capacity stays the
 * host's (load admission, each account's slots and walls), and each launch
 * still reads its item again and may wait. A pickup that cannot start passes
 * its start to the next in the order, so no lane keeps a slot free while
 * other ready work could take it.
 */
import {
  isWeightedLane,
  type Lane,
  type WeightedLane,
} from "../../shared/priorities/lanes.ts";
import type { RankerOutput } from "../../shared/priorities/ranker.ts";
import type { ItemClass } from "./allocation-store.ts";
import { type BatchItem, batchItemsOf } from "./queue-batch.ts";
import type { Action } from "./types.ts";
import {
  policyReason,
  type UnallocatedPolicy,
} from "../../shared/priorities/start-policy.ts";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";

/**
 * One pickup in the enforced order: the lane and objective of the member that
 * placed it (`orderedBy`, the target unless a batch member stands earlier in
 * the ranking), and why it stands there. A batch's claims each persist their
 * own member's charge; `why` lists the lanes the other members carry.
 */
export interface OrderedStart {
  target: string;
  orderedBy: string;
  lane: Lane | "unallocated";
  objective: string | null;
  why: string;
  /** Each member's own lane (a batch's claims each charge it), in `membersOf` order; absent for a single item. */
  memberLanes?: Array<Lane | "unallocated">;
  /** Set when the ranking did not read the pickup at all: it follows the unallocated work. */
  unranked?: true;
}

/** The pickups' start order the ranking set this tick, and the pickups it held back. */
export interface EnforcedOrder {
  starts: OrderedStart[];
  withheld: Array<{
    target: string;
    lane: Lane | "unallocated";
    why: string;
  }>;
}

interface Placed {
  action: Action;
  start: OrderedStart;
  /** The tier (ranked, unallocated, other) and the place within it. */
  rank: [number, number];
}

type Ranking = Pick<
  RankerOutput,
  "shortlist" | "unallocated" | "excluded" | "lanes"
>;

/** Where the ranking put each item: its eligible shortlist position, its place in the unallocated work, or why it excluded it. */
interface Places {
  positions: Map<string, { at: number; p: RankerOutput["shortlist"][number] }>;
  unallocated: Map<string, { at: number; reason: string }>;
  excluded: Map<string, string>;
}

/** Group ordered, active pickups into batches, bounded by one priority lane per batch. */
export type PickupBatcher = (
  ordered: Action[],
  laneOf?: (key: string) => string | null,
) => Action[];

/**
 * Reorder `actions`' pickups by `ranking`, keeping every other action where
 * it stands. `classes` is each item's lane as the ranking classified it.
 * Blocked items are withheld individually; active members of any pre-batched
 * action are promoted and split by lane rather than waiting behind a paused
 * lead or crossing lanes. When `batch` is provided, it runs on the ordered
 * active pickups so batches follow the enforced order and stay within one lane.
 */
export function enforcePickupOrder(
  actions: readonly Action[],
  ranking: Ranking,
  classes: Readonly<Record<string, ItemClass>>,
  policy: UnallocatedPolicy = "start",
  items: readonly SnapshotItem[] = [],
  batch?: PickupBatcher,
): { actions: Action[]; order: EnforcedOrder } {
  const places = placesOf(ranking);
  const pausedLanes = new Set<WeightedLane>(
    ranking.lanes.filter((l) => !l.inRotation).map((l) => l.lane),
  );
  const byKey = new Map(items.map((item) => [item.key, item]));
  const blocked = (target: string): Withheld | null => {
    const lane = classes[target]?.lane;
    if (lane !== undefined && isWeightedLane(lane) && pausedLanes.has(lane))
      return { target, lane, why: `its lane ${lane} ${PAUSED}` };
    // A classification that was excluded (or could not be read at all) has
    // not established that the pickup may bypass a restrictive policy.
    const unallocated =
      lane === undefined || lane === "excluded" || lane === "unallocated";
    if (!unallocated || policy === "start") return null;
    const item = byKey.get(target);
    const why =
      item === undefined
        ? "unallocated policy cannot evaluate the item"
        : policyReason(policy, item);
    return why === null ? null : { target, lane: "unallocated", why };
  };
  const laneBucket = (key: string): string | null => {
    const cls = classes[key]?.lane;
    if (cls === "excluded") return null;
    if (cls !== undefined) return cls;
    const pos = places.positions.get(key);
    if (pos !== undefined) return pos.p.lane;
    return places.unallocated.has(key) ? "unallocated" : null;
  };
  const surviving: Array<{ action: Action; index: number }> = [];
  const withheld: EnforcedOrder["withheld"] = [];
  actions.forEach((action, index) => {
    if (action.stage !== "pickup" || action.relaunch !== undefined) return;
    for (const kept of admitted(action, blocked, withheld, laneBucket))
      surviving.push({ action: kept, index });
  });
  const initial = surviving
    .map(({ action, index }) => place(action, index, places, classes))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
  const ordered = initial.map((p) => p.action);
  const batched = batch === undefined ? ordered : batch(ordered, laneBucket);
  const placed = batched
    .map((action, index) => place(action, index, places, classes))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
  const queue = placed.map((p) => p.action);
  const out: Action[] = [];
  const pickupSlots = actions.filter(
    (action) => action.stage === "pickup" && action.relaunch === undefined,
  ).length;
  let remainingSlots = pickupSlots;
  for (const action of actions)
    if (action.stage !== "pickup" || action.relaunch !== undefined)
      out.push(action);
    else {
      remainingSlots -= 1;
      // Batches may split into more pickups than the input had slots. The
      // extras keep the enforced order at the last pickup slot rather than
      // following every notify or follow-up action, which would launch a
      // promoted pickup last.
      if (remainingSlots === 0) out.push(...queue.splice(0));
      else {
        const next = queue.shift();
        if (next !== undefined) out.push(next);
      }
    }
  out.push(...queue);
  return {
    actions: out,
    order: { starts: placed.map((p) => p.start), withheld },
  };
}

function placesOf(ranking: Ranking): Places {
  return {
    positions: new Map(
      ranking.shortlist
        .filter((p) => p.eligible)
        .map((p, i) => [p.key, { at: i, p }] as const),
    ),
    unallocated: new Map(
      ranking.unallocated.map(
        (u, i) => [u.key, { at: i, reason: u.reason }] as const,
      ),
    ),
    excluded: new Map(ranking.excluded.map((e) => [e.key, e.reason])),
  };
}

const PAUSED =
  "is out of rotation (weight 0, or a weights file that does not read): it starts nothing while the ranking orders the starts";

type Withheld = EnforcedOrder["withheld"][number];

function partitionByLane(
  members: readonly BatchItem[],
  laneBucket: (key: string) => string | null,
): BatchItem[][] {
  const byLane: BatchItem[][] = [];
  const laneGroups = new Map<string, BatchItem[]>();
  for (const member of members) {
    const bucket = laneBucket(member.key);
    if (bucket === null) {
      byLane.push([member]);
      continue;
    }
    const group = laneGroups.get(bucket);
    if (group !== undefined) group.push(member);
    else {
      const created = [member];
      laneGroups.set(bucket, created);
      byLane.push(created);
    }
  }
  return byLane;
}

/** Filter out blocked items and split any pre-batched action by lane, promoting active members when its lead was blocked. */
function admitted(
  action: Action,
  blocked: (key: string) => Withheld | null,
  withheld: Withheld[],
  laneBucket: (key: string) => string | null,
): Action[] {
  const members = membersOfBatch(action);
  if (members.length === 0) return admittedSingle(action, blocked, withheld);
  const { kept, removed } = admittedMembers(action, members, blocked, withheld);
  if (kept.length === 0) return [];
  const byLane = partitionByLane(kept, laneBucket);
  if (removed.length === 0 && byLane.length === 1) return [action];
  return byLane.map((group) =>
    actionForGroup(action, group, removed, byLane.length > 1),
  );
}

/** A batched action's parsed members; empty when it carries none or its evidence does not read. */
function membersOfBatch(action: Action): BatchItem[] {
  const batch = batchItemsOf(action.evidence.batchItems);
  return batch.ok ? (batch.value ?? []) : [];
}

/** An unbatched action: started, or withheld whole when its own key is blocked. */
function admittedSingle(
  action: Action,
  blocked: (key: string) => Withheld | null,
  withheld: Withheld[],
): Action[] {
  const hold = blocked(action.target);
  if (hold === null) return [action];
  withheld.push(hold);
  return [];
}

/**
 * A batched action's members that survive their own blocks. A pre-batched
 * action's member list may not name the action's own target, and `blocked`
 * reads that lead from its own key, so it is checked explicitly rather than
 * trusted to the list.
 */
function admittedMembers(
  action: Action,
  members: readonly BatchItem[],
  blocked: (key: string) => Withheld | null,
  withheld: Withheld[],
): { kept: BatchItem[]; removed: string[] } {
  const kept: BatchItem[] = [];
  const removed: string[] = [];
  if (!members.some((member) => member.key === action.target)) {
    const omission = blocked(action.target);
    if (omission !== null) {
      removed.push(action.target);
      withheld.push(omission);
    }
  }
  for (const member of members) {
    const hold = blocked(member.key);
    if (hold === null) kept.push(member);
    else
      withheld.push(
        member.key === action.target
          ? hold
          : {
              ...hold,
              why: `${hold.why}; left out of ${action.target}'s batch`,
            },
      );
    if (hold !== null) removed.push(member.key);
  }
  return { kept, removed };
}

function actionForGroup(
  action: Action,
  group: readonly BatchItem[],
  removed: readonly string[],
  split: boolean,
): Action {
  const lead = group[0] as BatchItem;
  const suffix = groupSuffix(action, lead, removed, split);
  if (lead.key === action.target) {
    const { batchItems: _, ...evidence } = action.evidence;
    return {
      ...action,
      reason: `${action.reason}${suffix}`,
      evidence:
        group.length < 2
          ? evidence
          : { ...evidence, batchItems: JSON.stringify(group) },
    };
  }
  // A promoted member keeps its own action, so its evidence still carries the
  // admission facts (`blockingFor`, `factoryAncestor`, `pooled`, the item's
  // title/url/state and assignee) and its reason describes that item, not the
  // batch's lead. A pre-batched action built before this field existed falls
  // back to the member list's own fields.
  const member = action.batchMembers?.find((m) => m.target === lead.key);
  if (member !== undefined) {
    const { batchItems: _, ...evidence } = member.evidence;
    return {
      ...member,
      reason: `${member.reason}${suffix}`,
      evidence:
        group.length < 2
          ? evidence
          : { ...evidence, batchItems: JSON.stringify(group) },
    };
  }
  return {
    stage: action.stage,
    target: lead.key,
    record: action.record,
    reason: `${action.reason}${suffix}`,
    evidence: {
      servedPerson: lead.person,
      ...(lead.ancestor === undefined ? {} : { ancestorEpic: lead.ancestor }),
      ...(lead.ancestors === undefined
        ? {}
        : { ancestors: JSON.stringify(lead.ancestors) }),
      ...(group.length < 2 ? {} : { batchItems: JSON.stringify(group) }),
    },
  };
}

/** Why a split group's action stands apart: its promotion, the members left out, or the lane split. */
function groupSuffix(
  action: Action,
  lead: BatchItem | undefined,
  removed: readonly string[],
  split: boolean,
): string {
  const parts: string[] = [];
  if (lead !== undefined && lead.key !== action.target)
    parts.push(`promoted out of ${action.target}'s batch`);
  else if (split) parts.push("split by priority lane");
  if (removed.length > 0)
    parts.push(`${removed.join(", ")} left out under the priorities policy`);
  return parts.length === 0 ? "" : `; ${parts.join("; ")}`;
}

/** Where one pickup stands in the enforced order, and the charge and reason its start carries. */
function place(
  action: Action,
  index: number,
  places: Places,
  classes: Readonly<Record<string, ItemClass>>,
): Placed {
  const keys = membersOf(action);
  const lanes = (by: string): string =>
    keys.length < 2
      ? ""
      : `; batch ordered by ${by}, members' lanes ${keys.map((k) => `${k} ${classes[k]?.lane ?? "unclassified"}`).join(", ")}`;
  const memberLanes = (): Pick<OrderedStart, "memberLanes"> =>
    keys.length < 2
      ? {}
      : {
          memberLanes: keys.map((k) => {
            const lane = classes[k]?.lane;
            return lane === undefined || lane === "excluded"
              ? "unallocated"
              : lane;
          }),
        };
  const ranked = best(keys, (k) => places.positions.get(k)?.at);
  const position = ranked === null ? undefined : places.positions.get(ranked);
  if (position !== undefined)
    return {
      action,
      rank: [0, position.at],
      start: {
        target: action.target,
        orderedBy: ranked as string,
        lane: position.p.lane,
        objective: position.p.objective,
        why: `position ${position.p.position}: ${position.p.reason}${lanes(ranked as string)}`,
        ...memberLanes(),
      },
    };
  const loose = best(keys, (k) => places.unallocated.get(k)?.at);
  const free = loose === null ? undefined : places.unallocated.get(loose);
  if (free !== undefined)
    return {
      action,
      rank: [1, free.at],
      start: {
        target: action.target,
        orderedBy: loose as string,
        lane: "unallocated",
        objective: null,
        why: `after the ranked work, unallocated: ${free.reason}${lanes(loose as string)}`,
        ...memberLanes(),
      },
    };
  const reason = keys
    .map((k) => places.excluded.get(k))
    .find((r) => r !== undefined);
  return {
    action,
    rank: [2, index],
    start: {
      target: action.target,
      orderedBy: action.target,
      lane: "unallocated",
      objective: null,
      why: `after the ranked and unallocated work, not ranked: ${reason ?? "the ranking did not read it"}`,
      unranked: true,
    },
  };
}

/** The items a pickup starts: its target, and a batch's members. */
export function membersOf(action: Action): string[] {
  const batch = batchItemsOf(action.evidence.batchItems);
  const members = batch.ok ? (batch.value ?? []).map((m) => m.key) : [];
  return [action.target, ...members.filter((k) => k !== action.target)];
}

/** The key with the smallest place, or `null` when none has one. */
function best(
  keys: readonly string[],
  at: (key: string) => number | undefined,
): string | null {
  let found: string | null = null;
  let least = Number.POSITIVE_INFINITY;
  for (const k of keys) {
    const n = at(k);
    if (n !== undefined && n < least) {
      least = n;
      found = k;
    }
  }
  return found;
}
