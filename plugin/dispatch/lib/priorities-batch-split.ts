/**
 * A batch under the host's `priorities.enforce` opt-in
 * ([design](../../../design/priorities-and-overview.md#computed-ranking-proposes-a-shortlist)).
 * A batch's claims each take one of the starts the ranking orders, so a
 * batch may hold together only members that stand next to each other in
 * that order: a batch whose members have other ready work between them is
 * split into the runs that do, each run its own pickup. Otherwise a batch of
 * two core items would start both ahead of the tactical item the ranking put
 * between them.
 *
 * Splitting and re-leading read each member's own pickup as the plan made it
 * before batching (`Action.batchParts`); a batch that carries none stays
 * whole.
 */
import { batchItemsOf, type BatchItem } from "./queue-batch.ts";
import type { Action } from "./types.ts";

/** The items a pickup starts: its target, and a batch's members. */
export function membersOf(action: Action): string[] {
  const batch = batchItemsOf(action.evidence.batchItems);
  const members = batch.ok ? (batch.value ?? []).map((m) => m.key) : [];
  return [action.target, ...members.filter((k) => k !== action.target)];
}

/** Each member's own pickup, by key; `null` when the batch does not carry one for every member. */
export function partsOf(action: Action): Map<string, Action> | null {
  const parts = action.batchParts;
  if (parts === undefined) return null;
  const byKey = new Map(parts.map((p) => [p.target, p] as const));
  return membersOf(action).every((k) => byKey.has(k)) ? byKey : null;
}

/**
 * The pickup that starts `keys`, members of `batch` it can split (`partsOf`
 * answers for it): the member's own pickup for one; for several, the batch
 * itself narrowed to them while its lead is among them, else a batch led by
 * the first of them. `why` joins the reason.
 */
export function regroup(
  batch: Action,
  keys: readonly string[],
  why: string,
): Action {
  const parts = partsOf(batch) ?? new Map<string, Action>();
  const read = batchItemsOf(batch.evidence.batchItems);
  const items: BatchItem[] = (read.ok ? (read.value ?? []) : []).filter((i) =>
    keys.includes(i.key),
  );
  const lead = keys.includes(batch.target) ? batch.target : keys[0];
  const own = lead === undefined ? undefined : parts.get(lead);
  const base =
    own === undefined || (keys.length > 1 && lead === batch.target)
      ? batch
      : own;
  const { batchItems: _, ...evidence } = base.evidence;
  const { batchParts: _parts, ...action } = base;
  if (keys.length < 2)
    return { ...action, evidence, reason: `${base.reason}; ${why}` };
  const ordered = [
    ...items.filter((i) => i.key === lead),
    ...items.filter((i) => i.key !== lead),
  ];
  const list = (is: readonly BatchItem[]): string =>
    `one work-batch pickup for ${is.map((i) => i.key).join(", ")}`;
  const all = read.ok ? (read.value ?? []) : [];
  const stated = list(all);
  // The batch's own reason names every member: name the run's instead.
  const reason =
    base === batch && base.reason.includes(stated)
      ? base.reason.replace(stated, list(ordered))
      : base === batch
        ? base.reason
        : `${base.reason}; ${list(ordered)}`;
  return {
    ...action,
    reason: `${reason}; ${why}`,
    evidence: { ...evidence, batchItems: JSON.stringify(ordered) },
    batchParts: ordered.flatMap((i) => parts.get(i.key) ?? []),
  };
}

/**
 * Split each batch in `pickups` into the runs of members that stand next to
 * each other in the start order `rankOf` gives every item (tier, then place;
 * `index` is the pickup's place in the plan, for the items the ranking did
 * not place). Every other pickup is returned as it is.
 */
export function splitBatches(
  pickups: ReadonlyArray<{ action: Action; index: number }>,
  rankOf: (key: string, index: number) => readonly [number, number],
): Array<{ action: Action; index: number }> {
  const units = pickups.flatMap((p, owner) =>
    membersOf(p.action).map((key) => ({
      key,
      owner,
      rank: rankOf(key, p.index),
    })),
  );
  units.sort(
    (a, b) =>
      a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.owner - b.owner,
  );
  const runs = new Map<number, string[][]>();
  let previous: number | null = null;
  for (const u of units) {
    const own = runs.get(u.owner) ?? [];
    if (u.owner !== previous || own.length === 0) own.push([]);
    own.at(-1)?.push(u.key);
    runs.set(u.owner, own);
    previous = u.owner;
  }
  return pickups.flatMap((p, owner) => {
    const pieces = runs.get(owner) ?? [];
    if (pieces.length < 2) return [p];
    if (partsOf(p.action) === null) {
      // Kept whole, so the batch still takes its best member's place while each claim takes a start.
      console.warn(
        `priorities: ${p.action.target}'s batch carries no pickup per member and stays unsplit`,
      );
      return [p];
    }
    const why = `the enforced order puts other work between ${p.action.target}'s batch members, so ${pieces.map((r) => r.join(" + ")).join(", ")} start apart`;
    return pieces.map((keys) => ({
      action: regroup(p.action, keys, why),
      index: p.index,
    }));
  });
}
