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
  const first = charges.reduce(
    (earliest, { atMs }) => Math.min(earliest, weekStart(atMs)),
    weekStartMs,
  );
  let debt = 0;
  for (let fromMs = first; fromMs < weekStartMs; fromMs += WEEK_MS) {
    const week = charges.filter(
      ({ atMs, lane }) =>
        atMs >= fromMs && atMs < fromMs + WEEK_MS && isWeightedLane(lane),
    );
    const floor = week.reduce((sum, c) => sum + c.peripheralShare, 0);
    const peripheral = week.filter(({ lane }) => lane === "peripheral").length;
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
  readonly placeOf: (issue: SourceItemRef, repo: string) => Place;
}

/** What each lane counts from. A lane that had nothing to start claims no
 * arrears for that time. Kept in memory: after a restart each lane counts from
 * Monday. */
interface Turns {
  readonly week: number;
  readonly ready: ReadonlySet<string>;
  readonly startN: Partial<Record<WeightedLane, number>>;
}

type Charge = WeekCharge & { readonly pending: boolean };

export function createPriorities({ storage, clock, source }: PriorityOptions) {
  const names = [
    issueNames(source),
    ...(source.linear ? [linearIssueNames(source.forgeId, source.linear)] : []),
  ];
  let turns: Turns | undefined;
  let withoutParent = new Set<string>();
  /** The debt is fixed when a week opens, so it is worked out once a week
   * and again when a record read later places the past starts anew. */
  let opening:
    | { readonly week: number; readonly records: string; readonly debt: number }
    | undefined;

  /** The records as read now, and what was read, to tell when it changes. */
  const readNow = () => {
    const owner = storage.ownerPriorities();
    const files = source.repositories.map(
      (repository) =>
        [
          repoName(repository),
          source.reader.knownPriorities?.(repository),
        ] as const,
    );
    return {
      records: priorityRecords(owner, new Map(files)),
      read: JSON.stringify([owner ?? null, files]),
    };
  };
  const recordsNow = () => readNow().records;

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

  /** This week's starts as the records place them now, so a corrected record
   * also corrects what was counted. A start earned the peripheral lane its share
   * under the weights of that time, which later ones do not change. */
  function chargesOf(
    records: PriorityRecords,
    since: number,
    now = true,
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
      const repository = names
        .find(({ partition }) => partition === issue.partition)
        ?.find(issue.item);
      const { lane, objectiveId = null } = repository
        ? placeIssue(records, issue, repoName(repository), now)
        : { lane: "unallocated" as const };
      return {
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

    /** The order now. Without a record in force there is none, and the
     * tracker's priority decides. */
    order(): PriorityOrder | undefined {
      withoutParent = new Set();
      const { records, read } = readNow();
      if (records.governing.size === 0) return undefined;
      const weekStartMs = weekStart(clock.wallMs());
      const charges = chargesOf(records, weekStartMs);
      if (opening?.week !== weekStartMs || opening.records !== read) {
        const before = chargesOf(records, 0, false);
        const debt = openingDebt(
          before.filter(({ atMs }) => atMs < weekStartMs),
          weekStartMs,
        );
        opening = { week: weekStartMs, records: read, debt };
      }
      const { startN = {} } = turns?.week === weekStartMs ? turns : {};
      const common = {
        enforce: true,
        weights: records.lanes,
        week: { d0: opening.debt, charges },
        epochs: { startN },
      };
      return {
        policyOf: (repo) => ({
          ...common,
          objectives: records.governing.get(repo)?.objectives ?? [],
        }),
        overall: { ...common, objectives: allObjectives(records) },
        placeOf: (issue, repo) => placeIssue(records, issue, repo),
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
