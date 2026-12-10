/**
 * The pickups' start order under the host's `priorities.enforce` opt-in
 * ([design](../../../design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist)):
 * each start the host's capacity allows goes to the pickup the ranking puts
 * first. The order is the shortlist's eligible positions, then the
 * unallocated work in the ranking's order, then any other pickup the ranking
 * did not place, in the plan's order. A pickup whose lane a weight of 0 took
 * out of rotation is withheld and reported, so a paused lane starts nothing.
 *
 * A batch's claims each take a start, so a batch holds together only members
 * that stand next to each other in the order (`priorities-batch-split.ts`),
 * and only members of one priority lane. When the plan defers grouping under
 * `priorities.enforce`, the batch is formed here on the ordered pickups, so it
 * follows that order and the lane each member was ranked in.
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
import {
  membersOf,
  partsOf,
  regroup,
  splitBatches,
} from "./priorities-batch-split.ts";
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
 * it stands. `classes` is each item's lane as the ranking classified it. A
 * batch member whose lane is out of rotation leaves the batch, the lead
 * included: the others start under one of their own. A batch that does not
 * carry its members' own pickups is withheld whole when its lead's lane is
 * out of rotation, since its launch reads its items through the lead, and is
 * never split. When `batch` is provided, it runs on the ordered active
 * pickups so batches follow the enforced order and stay within one lane.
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
  const withheld: EnforcedOrder["withheld"] = [];
  const kept: Array<{ action: Action; index: number }> = [];
  actions.forEach((action, index) => {
    if (action.stage !== "pickup" || action.relaunch !== undefined) return;
    const left = withoutPaused(action, blocked, withheld, classes);
    if (left === null) return;
    for (const part of byLane(left, laneBucket))
      kept.push({ action: part, index });
  });
  const initial = kept
    .map(({ action, index }) => place(action, index, places, classes))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
  const ordered = initial.map((p) => p.action);
  const batched = batch === undefined ? ordered : batch(ordered, laneBucket);
  const placed = splitBatches(
    batched.map((action, index) => ({ action, index })),
    (key, index) => rankOf(places, key, index),
  ).map((p) => place(p.action, p.index, places, classes));
  placed.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
  const queue = placed.map((p) => p.action);
  const slots = actions.filter(
    (a) => a.stage === "pickup" && a.relaunch === undefined,
  ).length;
  const out: Action[] = [];
  let filled = 0;
  for (const action of actions)
    if (action.stage !== "pickup" || action.relaunch !== undefined)
      out.push(action);
    else if (++filled < slots) {
      const next = queue.shift();
      if (next !== undefined) out.push(next);
    }
    // The last pickup's slot takes the rest, the pieces of a split batch included.
    else out.push(...queue.splice(0));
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

/** Where the ranking puts one item: tier (ranked, unallocated, other) and place; an item it did not place keeps its pickup's place in the plan. */
function rankOf(places: Places, key: string, index: number): [number, number] {
  const ranked = places.positions.get(key);
  if (ranked !== undefined) return [0, ranked.at];
  const loose = places.unallocated.get(key);
  return loose === undefined ? [2, index] : [1, loose.at];
}

/**
 * Split a batched pickup into one pickup per priority lane, when it carries
 * each member's own: a batch's claims each charge their lane, so members of
 * different lanes start apart. A batch without its members' own pickups keeps
 * its lead's evidence and is left whole.
 */
function byLane(
  action: Action,
  laneBucket: (key: string) => string | null,
): Action[] {
  const keys = membersOf(action);
  if (keys.length < 2 || partsOf(action) === null) return [action];
  const groups: string[][] = [];
  const byBucket = new Map<string, string[]>();
  for (const key of keys) {
    const bucket = laneBucket(key);
    if (bucket === null) {
      groups.push([key]);
      continue;
    }
    const group = byBucket.get(bucket);
    if (group !== undefined) group.push(key);
    else {
      const created = [key];
      byBucket.set(bucket, created);
      groups.push(created);
    }
  }
  if (groups.length < 2) return [action];
  return groups.map((group) =>
    regroup(
      action,
      group,
      `split by priority lane from ${action.target}'s batch`,
    ),
  );
}

/** Remove the blocked members, a blocked lead included where the batch can start under another; else hold a blocked lead's entire batch. */
function withoutPaused(
  action: Action,
  blocked: (key: string) => Withheld | null,
  withheld: Withheld[],
  classes: Readonly<Record<string, ItemClass>>,
): Action | null {
  const lead = blocked(action.target);
  const batch = batchItemsOf(action.evidence.batchItems);
  const members = batch.ok ? (batch.value ?? []) : [];
  if (lead !== null && members.length > 1 && partsOf(action) !== null)
    return withoutLead(action, lead, blocked, withheld);
  if (lead !== null) {
    withheld.push(
      lead,
      ...behindLead(
        lead,
        members.map((m) => m.key),
        classes,
      ),
    );
    return null;
  }

  const kept: BatchItem[] = [];
  const removed: string[] = [];
  const holds: Withheld[] = [];
  for (const member of members) {
    const hold = blocked(member.key);
    if (hold === null) kept.push(member);
    else {
      removed.push(member.key);
      holds.push(hold);
      withheld.push({
        ...hold,
        why: `${hold.why}; left out of ${action.target}'s batch`,
      });
    }
  }
  if (removed.length === 0) return action;
  if (partsOf(action) !== null)
    return regroup(
      action,
      membersOf(action).filter((k) => !removed.includes(k)),
      leftOut(holds),
    );
  const { batchItems: _, ...evidence } = action.evidence;
  return {
    ...action,
    reason: `${action.reason}; ${leftOut(holds)}`,
    evidence:
      kept.length < 2
        ? evidence
        : { ...evidence, batchItems: JSON.stringify(kept) },
  };
}

/** The reason a batch's pickup names for the members it left out: each one's own cause. */
function leftOut(holds: readonly Withheld[]): string {
  return `left out: ${holds.map((h) => `${h.target} (${h.why})`).join("; ")}`;
}

/** A batch whose lead is held: its other members start without it, under one of their own. */
function withoutLead(
  action: Action,
  lead: Withheld,
  blocked: (key: string) => Withheld | null,
  withheld: Withheld[],
): Action | null {
  const holds: Withheld[] = [lead];
  const held: Withheld[] = [];
  const kept: string[] = [];
  for (const key of membersOf(action).slice(1)) {
    const hold = blocked(key);
    if (hold === null) kept.push(key);
    else {
      holds.push(hold);
      held.push({
        ...hold,
        why: `${hold.why}; left out of ${action.target}'s batch`,
      });
    }
  }
  // The lead's entry claims its batch starts without it only when a member does.
  withheld.push(
    kept.length === 0
      ? lead
      : { ...lead, why: `${lead.why}; its batch starts without it` },
    ...held,
  );
  return kept.length === 0 ? null : regroup(action, kept, leftOut(holds));
}

function behindLead(
  lead: Withheld,
  keys: string[],
  classes: Readonly<Record<string, ItemClass>>,
): Withheld[] {
  return keys
    .filter((target) => target !== lead.target)
    .map((target) => {
      const lane = classes[target]?.lane;
      return {
        target,
        lane: lane === undefined || lane === "excluded" ? lead.lane : lane,
        why: `batched behind ${lead.target}: ${lead.why}`,
      };
    });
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

export { membersOf };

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
