// Scope: what is in force of the declared priorities, what of them does not count
// now and why, and what started this week. The administrator's command prints
// it, and the dashboard shows it.
import { MAX_OBJECTIVE_WORK } from "@jig/protocol/priorities-status";
import type { HubClock } from "../core/clock.ts";
import {
  cleanNumber,
  laneShares,
  objectiveShares,
  WEIGHTED_LANES,
} from "../core/eligibility/index.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { grantedHosts } from "./issue-offers.ts";
import type { Priorities } from "./priorities.ts";
import type { GoverningRecord } from "./priority-records.ts";

export interface PrioritiesOverviewOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "ownerPriorities" | "enrollments"
  >;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly priorities: Pick<Priorities, "state" | "withoutParent">;
}

/** Where an objective selects issues that no host may start. */
function unserved(
  { storage, clock }: PrioritiesOverviewOptions,
  records: readonly GoverningRecord[],
): string[] {
  const granted = new Set(
    grantedHosts(storage.enrollments(), clock.wallMs()).flatMap(
      ({ scope }) => scope.repositories,
    ),
  );
  return records.flatMap(({ objectives }) =>
    objectives.flatMap(({ name, selectors }) =>
      [...new Set(selectors.map(({ scope }) => scope))]
        .filter((scope) => !granted.has(scope.toLowerCase()))
        .map(
          (scope) =>
            `${name}: no host may work in ${scope}, so nothing of it starts there`,
        ),
    ),
  );
}

/** What is in force, and what started since Monday. */
export function prioritiesOverview(options: PrioritiesOverviewOptions) {
  const { storage, priorities } = options;
  const { records, weekStartMs, charges } = priorities.state();
  const { governing, lanes, problems } = records;
  const startsOf = (lane: string, objective?: string) =>
    charges.filter(
      (charge) =>
        charge.lane === lane &&
        (objective === undefined || charge.objective === objective),
    );
  const started = (lane: string) => startsOf(lane).length;
  const shares = laneShares(lanes);
  const inForce = [...new Set(governing.values())];
  const owner = storage.ownerPriorities();
  return {
    individual: owner
      ? {
          revision: owner.revision,
          actor: owner.actor,
          keptAtMs: owner.keptAtMs,
        }
      : null,
    records: inForce.map((record) => {
      const { level, scope, revision, objectives } = record;
      return {
        level,
        scope,
        revision,
        repositories: [...governing].flatMap(([repo, governs]) =>
          governs === record ? [repo] : [],
        ),
        objectives: WEIGHTED_LANES.flatMap((lane) => {
          const own = objectives.filter((o) => o.lane === lane);
          const parts = objectiveShares(own);
          return own.map(({ id, name }) => {
            const starts = startsOf(lane, id);
            return {
              name,
              lane,
              share: cleanNumber(parts.get(id) ?? 0),
              started: starts.length,
              work: [
                ...new Set(starts.map(({ claimId }) => claimId).reverse()),
              ].slice(0, MAX_OBJECTIVE_WORK),
            };
          });
        }),
      };
    }),
    weekStartMs,
    lanes: WEIGHTED_LANES.map((lane) => ({
      lane,
      share: cleanNumber(shares[lane]),
      started: started(lane),
    })),
    urgent: started("urgent"),
    highBugs: started("bug-high"),
    unallocated: started("unallocated"),
    problems: [
      ...problems,
      ...unserved(options, inForce),
      ...priorities
        .withoutParent()
        .map(
          (issue) =>
            `${issue}: a parent was not read, and no objective names the issue itself, so it goes last`,
        ),
    ],
  };
}

export type PrioritiesOverview = ReturnType<typeof prioritiesOverview>;
