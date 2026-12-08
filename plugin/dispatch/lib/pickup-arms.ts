/** The first drives handed back by completed process-runtime pickups. */
import type { ReadRecord } from "./launches.ts";
import type { RepoTarget } from "./types.ts";

export type PickupArms = ReadonlyMap<number, ReadonlySet<string>>;

/** The pull request named by a completed pickup's authenticated result. */
export function pickupResultPr(
  { record, state, result, next }: ReadRecord,
  repo: RepoTarget,
): number | null {
  const prefix = `drive@${repo.slug}#`;
  if (
    record.action !== "pickup" ||
    record.repoPath !== repo.path ||
    record.repo !== repo.slug ||
    state.kind !== "ended" ||
    result !== "done" ||
    next == null ||
    !("address" in next) ||
    !next.address.startsWith(prefix)
  )
    return null;
  const key = next.address.slice(prefix.length);
  const pr = Number(key);
  return /^[1-9][0-9]*$/.test(key) && Number.isSafeInteger(pr) ? pr : null;
}

export function pickupArms(
  records: readonly ReadRecord[],
  repo: RepoTarget,
): PickupArms {
  const prs = new Map<number, Set<string>>();
  for (const pickup of records) {
    const branch = pickup.record.workspace?.branch;
    const pr = pickupResultPr(pickup, repo);
    if (pr === null || !branch) continue;
    const branches = prs.get(pr) ?? new Set<string>();
    branches.add(branch);
    prs.set(pr, branches);
  }
  return prs;
}

/** The forge must name the branch the dispatcher opened in this same repository. */
export function pickupAsked(
  arms: PickupArms | undefined,
  pr: { number: number; headRefName: string; isCrossRepository?: boolean },
): boolean {
  return (
    pr.isCrossRepository === false &&
    arms?.get(pr.number)?.has(pr.headRefName) === true
  );
}
