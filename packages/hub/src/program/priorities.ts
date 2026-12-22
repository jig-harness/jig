// Scope: the order in which the Hub starts issues, by the declared priorities.
// It joins the records in force with the starts of this week over all
// repositories. A week begins on Monday, 00:00 UTC. The records come with
// answers that the Hub asks for anyway, and the starts and the parents of an
// issue from what it stores.
import type { HubClock } from "../core/clock.ts";
import {
  isWeightedLane,
  type RankingPolicy,
  WEIGHTED_LANES,
  type WeekCharge,
  type WeightedLane,
} from "../core/eligibility/index.ts";
import type { GithubRepository } from "../intake/index.ts";
import type { RecoveredHubStorage, SourceItemRef } from "../storage/index.ts";
import { type IssueSource, repoName } from "./issue-offers.ts";
import { issueNames, linearIssueNames } from "./pickup-input.ts";
import {
  allObjectives,
  type Place,
  placeOf,
  type PriorityRecords,
  priorityRecords,
  type RepositoryHold,
  sharesUnder,
} from "./priority-records.ts";

const DAY_MS = 86_400_000;

/** 1 January 1970 was a Thursday, so a Monday came three days before it. */
export const weekStart = (nowMs: number) =>
  (Math.floor((Math.floor(nowMs / DAY_MS) + 3) / 7) * 7 - 3) * DAY_MS;

const WEEK_MS = 7 * DAY_MS;

/** What the peripheral lane is owed when the week opens: the share that the
 * last week's starts gave it and that its own starts did not repay, the debt
 * that week opened with first. The first week with starts opened with none. */
export function openingDebt(
  charges: readonly WeekCharge[],
  weekStartMs: number,
): number {
  const weeks = new Map<number, { floor: number; peripheral: number }>();
  let first = weekStartMs;
  for (const { atMs, lane, peripheralShare } of charges) {
    if (atMs >= weekStartMs || !isWeightedLane(lane)) continue;
    const fromMs = weekStart(atMs);
    const week = weeks.get(fromMs) ?? { floor: 0, peripheral: 0 };
    week.floor += peripheralShare;
    if (lane === "peripheral") week.peripheral += 1;
    weeks.set(fromMs, week);
    first = Math.min(first, fromMs);
  }
  let debt = 0;
  for (let fromMs = first; fromMs < weekStartMs; fromMs += WEEK_MS) {
    const { floor = 0, peripheral = 0 } = weeks.get(fromMs) ?? {};
    debt = Math.max(0, floor - Math.max(0, peripheral - debt));
  }
  return debt;
}

export interface PriorityOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "ownerPriorities" | "ownerWeights" | "priorityFacts" | "issueStarts"
  >;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly source: Pick<
    IssueSource,
    "forgeId" | "repositories" | "reader" | "linear"
  >;
}

/** The order at one moment. */
export interface PriorityOrder {
  /** How the issues of one repository rank. */
  readonly policyOf: (repo: string) => RankingPolicy;
  /** How those of all repositories go together. */
  readonly overall: RankingPolicy;
  readonly placeOf: (issue: SourceItemRef, repo: string) => Place | undefined;
}

/** What each lane counts from. A lane that had nothing to start claims no
 * arrears for that time. Kept in memory: after a restart each lane counts from
 * Monday. */
interface Turns {
  readonly week: number;
  readonly ready: ReadonlySet<string>;
  readonly startN: Partial<Record<WeightedLane, number>>;
}

type Charge = WeekCharge & {
  readonly pending: boolean;
  readonly repo: string | null;
};

/** For each repository, how many starts the Hub made since its last one: all
 * of them for one that never started. An offer that no host took yet counts. */
export function startsWaited(
  starts: readonly Pick<Charge, "repo" | "atMs">[],
  repos: readonly string[],
): Record<string, number> {
  const order = [...starts].sort((a, b) => a.atMs - b.atMs);
  const waited = Object.fromEntries(repos.map((repo) => [repo, order.length]));
  order.forEach(({ repo }, at) => {
    if (repo !== null) waited[repo] = order.length - 1 - at;
  });
  return waited;
}

/** The ranking of one repository under the owner's holds of it. */
function heldPolicy(
  policy: RankingPolicy,
  hold: RepositoryHold | undefined,
): RankingPolicy {
  if (!hold) return policy;
  return {
    ...policy,
    unallocatedPolicy: hold.unallocated,
    ...(hold.otherBugs
      ? { weights: { ...policy.weights, "bug-other": 0 } }
      : {}),
  };
}

export function createPriorities({ storage, clock, source }: PriorityOptions) {
  const names = [
    issueNames(source),
    ...(source.linear ? [linearIssueNames(source.forgeId, source.linear)] : []),
  ];
  let turns: Turns | undefined;
  let withoutParent = new Set<string>();

  function repositoryOf(issue: SourceItemRef) {
    const repository = names
      .find(({ partition }) => partition === issue.partition)
      ?.find(issue.item);
    return repository ? repoName(repository) : null;
  }

  const recordsNow = () =>
    priorityRecords(
      storage.ownerPriorities(),
      new Map(
        source.repositories.map((repository) => [
          repoName(repository),
          source.reader.knownPriorities?.(repository),
        ]),
      ),
    );

  function placeIssue(
    records: PriorityRecords,
    issue: SourceItemRef,
    repo: string,
    now = true,
  ): Place {
    const facts = storage.priorityFacts(issue);
    if (!facts) return { lane: "unallocated" };
    const place = placeOf(facts, repo, records);
    if (now && place.lane === "unallocated" && facts.parentUnread)
      withoutParent.add(`${repo} ${facts.key ?? issue.item}`);
    return place;
  }

  /** The starts since then as the records place them now, so a corrected
   * record also corrects what was counted; those from `notedFrom` on note a
   * parent that was not read. A start earned the peripheral lane its share
   * under the weights of that time, which later ones do not change. */
  function chargesOf(
    records: PriorityRecords,
    since: number,
    notedFrom = since,
  ): Charge[] {
    const past = storage.ownerWeights().map(({ fromMs, weights }) => ({
      fromMs,
      share: sharesUnder(weights).peripheral,
    }));
    const byDefault = sharesUnder(null).peripheral;
    const shareAt = (atMs: number) =>
      past.findLast(({ fromMs }) => fromMs <= atMs)?.share ?? byDefault;
    return storage.issueStarts(since).map((start) => {
      const { workId, atMs, pending, ...issue } = start;
      const repo = repositoryOf(issue);
      const { lane, objectiveId = null } = repo
        ? placeIssue(records, issue, repo, atMs >= notedFrom)
        : { lane: "unallocated" as const };
      return {
        repo,
        claimId: workId,
        lane: lane === "excluded" ? "unallocated" : lane,
        objective: objectiveId,
        peripheralShare: shareAt(atMs),
        atMs,
        pending,
      };
    });
  }

  function state() {
    const records = recordsNow();
    const weekStartMs = weekStart(clock.wallMs());
    return { records, weekStartMs, charges: chargesOf(records, weekStartMs) };
  }

  return {
    state,

    /** The issues that the last order left outside every objective only
     * because the Hub never read one of their parents. */
    withoutParent: (): readonly string[] => [...withoutParent],

    /** The order now. Without a record or a hold, tracker priority orders
     * each repository and the stored starts still determine due turns. */
    order(): PriorityOrder {
      withoutParent = new Set();
      const records = recordsNow();
      const { governing, holds } = records;
      const enforce = governing.size > 0 || Object.keys(holds).length > 0;
      const weekStartMs = weekStart(clock.wallMs());
      // Every start as the records and issues place it now, so what was read
      // late also corrects the debt the week opened with.
      const all = enforce ? chargesOf(records, 0, weekStartMs) : [];
      const charges = all.filter(({ atMs }) => atMs >= weekStartMs);
      const { startN = {} } = turns?.week === weekStartMs ? turns : {};
      const common = {
        enforce,
        weights: records.lanes,
        week: { d0: openingDebt(all, weekStartMs), charges },
        epochs: { startN },
      };
      const repos = source.repositories.map(repoName);
      const starts = enforce
        ? all
        : storage.issueStarts(0).map((start) => ({
            repo: repositoryOf(start),
            atMs: start.atMs,
          }));
      return {
        policyOf: (repo) =>
          heldPolicy(
            { ...common, objectives: governing.get(repo)?.objectives ?? [] },
            holds[repo.toLowerCase()],
          ),
        overall: {
          ...common,
          objectives: allObjectives(records),
          startsWaited: startsWaited(starts, repos),
        },
        placeOf: (issue, repo) =>
          enforce ? placeIssue(records, issue, repo) : undefined,
      };
    },

    /** Whether the last answers about these repositories told what their
     * records hold. */
    knows: (repositories: Iterable<GithubRepository>) =>
      [...repositories].every(
        (repository) =>
          source.reader.knownPriorities?.(repository) !== undefined,
      ),

    /** Note which lanes have an issue to start: one of these, or one that no
     * host took yet. A lane that had none begins to count now. */
    noteReady(offerable: Iterable<string>) {
      const { weekStartMs, charges } = state();
      const pending = charges.filter((charge) => charge.pending);
      const lanes = new Set([...offerable, ...pending.map(({ lane }) => lane)]);
      const kept = turns?.week === weekStartMs ? turns : undefined;
      const N = charges.filter(({ lane }) => isWeightedLane(lane)).length;
      const startN = { ...kept?.startN };
      for (const lane of WEIGHTED_LANES)
        if (kept && lanes.has(lane) && !kept.ready.has(lane)) startN[lane] = N;
      turns = { week: weekStartMs, ready: lanes, startN };
    },
  };
}

export type Priorities = ReturnType<typeof createPriorities>;
