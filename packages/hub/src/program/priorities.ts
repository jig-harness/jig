// Scope: the order in which the Hub starts issues, by the declared priorities.
// It joins the records in force with the starts of this week over all
// repositories. A week begins on Monday, 00:00 UTC. The records come with
// answers that the Hub asks for anyway, and the starts and the parents of an
// issue from what it stores.
import type { HubClock } from "../core/clock.ts";
import {
  isWeightedLane,
  laneShares,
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
  type Place,
  placeOf,
  type PriorityRecords,
  priorityRecords,
} from "./priority-records.ts";

const DAY_MS = 86_400_000;

/** 1 January 1970 was a Thursday, so a Monday came three days before it. */
export const weekStart = (nowMs: number) =>
  (Math.floor((Math.floor(nowMs / DAY_MS) + 3) / 7) * 7 - 3) * DAY_MS;

export interface PriorityOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "ownerPriorities" | "priorityFacts" | "issueStarts"
  >;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly source: Pick<
    IssueSource,
    "forgeId" | "repositories" | "reader" | "linear"
  >;
}

/** The order at one moment. */
export interface PriorityOrder {
  readonly policyOf: (repo: string) => RankingPolicy;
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

export function createPriorities({ storage, clock, source }: PriorityOptions) {
  const names = [
    issueNames(source),
    ...(source.linear ? [linearIssueNames(source.forgeId, source.linear)] : []),
  ];
  let turns: Turns | undefined;
  let withoutParent = new Set<string>();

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
  ): Place {
    const facts = storage.priorityFacts(issue);
    if (!facts) return { lane: "unallocated" };
    const place = placeOf(facts, repo, records);
    if (place.lane === "unallocated" && facts.parentUnread)
      withoutParent.add(`${repo} ${facts.key ?? issue.item}`);
    return place;
  }

  /** This week's starts as the records place them now, so a corrected record
   * also corrects what was counted. */
  function chargesOf(records: PriorityRecords, since: number): WeekCharge[] {
    const { peripheral: peripheralShare } = laneShares(records.lanes);
    return storage.issueStarts(since).map(({ workId, atMs, ...issue }) => {
      const repository = names
        .find(({ partition }) => partition === issue.partition)
        ?.find(issue.item);
      const { lane, objectiveId = null } = repository
        ? placeIssue(records, issue, repoName(repository))
        : { lane: "unallocated" as const };
      return {
        claimId: workId,
        lane: lane === "excluded" ? "unallocated" : lane,
        objective: objectiveId,
        peripheralShare,
        atMs,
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
      const records = recordsNow();
      if (records.governing.size === 0) return undefined;
      const weekStartMs = weekStart(clock.wallMs());
      const charges = chargesOf(records, weekStartMs);
      const { startN = {} } = turns?.week === weekStartMs ? turns : {};
      return {
        policyOf: (repo) => ({
          enforce: true,
          weights: records.lanes,
          week: { d0: 0, charges },
          epochs: { startN },
          objectives: records.governing.get(repo)?.objectives ?? [],
        }),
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

    /** Note which lanes have an issue to start. One that had none begins to
     * count now. */
    noteReady(lanes: ReadonlySet<string>) {
      const { weekStartMs, charges } = state();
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
