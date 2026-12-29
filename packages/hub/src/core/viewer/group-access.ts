// Scope: what the groups a provider verified at sign-in give: the mapping and
// the teams of the running Hub applied to them. Each mapped group is a part of
// its own.
import type { ViewerCapability } from "@jig/protocol/contract";
import { readsFleet } from "./access.ts";
import { uniqueSorted } from "./sorted.ts";
import type { FleetScope } from "./ports.ts";

export interface GroupGrant {
  /** The value the provider sends for the group. */
  readonly group: string;
  /** `all` is every repository the Hub serves when a request is decided. */
  readonly repositories: "all" | readonly string[];
  readonly capabilities: readonly ViewerCapability[];
  /** `team-scoped` is the machines of the teams that name this group. */
  readonly fleetScope: Extract<FleetScope, "none" | "all" | "team-scoped">;
}

/** The people of these provider groups, and the shared machines they see. */
export interface GroupTeam {
  readonly teamId: string;
  readonly groups: readonly string[];
  readonly hostIds: readonly string[];
}

/** More groups than this count as a provider's answer that was cut off. */
const MAX_GROUPS = 200;
const MAX_GROUP_LENGTH = 256;

export type GroupProblem = "missing" | "malformed" | "too-many";
/** Why the groups of a sign-in give nothing: no mapped group is among them. */
export type GroupLack = GroupProblem | "unmapped";
export interface VerifiedGroups {
  readonly groups: readonly string[];
  readonly problem?: GroupProblem;
}

/** The groups of a verified ID token. A claim that is missing, malformed or
 * replaced by a provider's "too many groups" marker counts as no groups. */
export function groupsOf(
  claims: Readonly<Record<string, unknown>>,
  groupClaim: string,
): VerifiedGroups {
  const none = (problem: GroupProblem) => ({ groups: [], problem });
  const elsewhere = claims._claim_names;
  if (
    claims.hasgroups === true ||
    claims.hasgroups === "true" ||
    (typeof elsewhere === "object" &&
      elsewhere !== null &&
      Object.hasOwn(elsewhere, groupClaim))
  )
    return none("too-many");
  if (!Object.hasOwn(claims, groupClaim)) return none("missing");
  const value = claims[groupClaim];
  if (
    !Array.isArray(value) ||
    !value.every(
      (group): group is string =>
        typeof group === "string" &&
        group !== "" &&
        group.length <= MAX_GROUP_LENGTH &&
        group.isWellFormed(),
    )
  )
    return none("malformed");
  if (value.length > MAX_GROUPS) return none("too-many");
  return { groups: uniqueSorted(value) };
}

export type GroupPart = Omit<GroupGrant, "group" | "repositories"> & {
  readonly repositories: readonly string[];
  /** The teams that name the group, and the machines they list. */
  readonly teamIds?: readonly string[];
  readonly teamHostIds?: readonly string[];
};

const teamsOf = (teams: readonly GroupTeam[], group: string) => {
  const named = teams.filter(({ groups }) => groups.includes(group));
  return {
    teamIds: uniqueSorted(named.map(({ teamId }) => teamId)),
    teamHostIds: uniqueSorted(named.flatMap(({ hostIds }) => hostIds)),
  };
};

export function groupAccess(
  grants: readonly GroupGrant[],
  served: () => readonly string[],
  teams: () => readonly GroupTeam[] = () => [],
) {
  const byGroup = new Map(grants.map((grant) => [grant.group, grant]));
  return {
    /** One part for each mapped group, and none for any other. */
    partsOf: (groups: readonly string[] = []): GroupPart[] =>
      groups.flatMap((group) => {
        const grant = byGroup.get(group);
        if (!grant) return [];
        const { group: _group, repositories, ...part } = grant;
        return [
          {
            ...part,
            ...(part.fleetScope === "team-scoped"
              ? teamsOf(teams(), group)
              : {}),
            repositories: repositories === "all" ? served() : repositories,
          },
        ];
      }),
  };
}
export type GroupAccess = ReturnType<typeof groupAccess>;

/** What decides at one moment what a group gives. */
export interface GroupMapping {
  readonly grants: readonly GroupGrant[];
  readonly teams: readonly GroupTeam[];
}

/** What a change of teams does to each of these groups: the machines that all
 * teams together show it now and did not before, and the other way round. A
 * group without a grant shows nobody anything, whatever its teams list. */
export function teamDifference(
  { grants, teams: before }: GroupMapping,
  after: readonly GroupTeam[],
  groups: readonly string[],
) {
  const without = (one: readonly string[], other: readonly string[]) =>
    one.filter((hostId) => !other.includes(hostId));
  return {
    groups: groups
      .map((group) => {
        const had = teamsOf(before, group).teamHostIds;
        const has = teamsOf(after, group).teamHostIds;
        return { group, gains: without(has, had), loses: without(had, has) };
      })
      .filter(({ gains, loses }) => gains.length + loses.length > 0),
    withoutGrant: groups.filter(
      (group) =>
        !grants.some(
          (grant) =>
            grant.group === group &&
            grant.fleetScope === "team-scoped" &&
            readsFleet(grant),
        ),
    ),
  };
}

/** Whether `after` gives these groups less than `before` did. */
export function narrows(
  before: GroupMapping,
  after: GroupMapping,
  groups: readonly string[],
): boolean {
  const held = ({ grants }: GroupMapping) =>
    grants.filter(({ group }) => groups.includes(group));
  const now = held(after);
  const known = new Map<GroupMapping, Map<string, ReadonlySet<string>>>([
    [before, new Map()],
    [after, new Map()],
  ]);
  /** Each group's machines are looked up once for all rights and repositories. */
  const machinesOf = (mapping: GroupMapping, grant: GroupGrant) => {
    if (grant.fleetScope !== "team-scoped") return new Set<string>();
    const kept = known.get(mapping);
    const machines =
      kept?.get(grant.group) ??
      new Set(teamsOf(mapping.teams, grant.group).teamHostIds);
    kept?.set(grant.group, machines);
    return machines;
  };
  /** Whether these grants together show every machine that this one showed. */
  const showsAsMany = (grant: GroupGrant, others: readonly GroupGrant[]) =>
    grant.fleetScope === "none" ||
    others.some(({ fleetScope }) => fleetScope === "all") ||
    (grant.fleetScope === "team-scoped" &&
      [...machinesOf(before, grant)].every((hostId) =>
        others.some((other) => machinesOf(after, other).has(hostId)),
      ));
  const covers = (
    grant: GroupGrant,
    capability: ViewerCapability,
    repoId: string | undefined,
  ) => {
    const others = now.filter(
      (other) =>
        other.capabilities.includes(capability) &&
        (other.repositories === "all" ||
          (repoId !== undefined && other.repositories.includes(repoId))),
    );
    return others.length > 0 && showsAsMany(grant, others);
  };
  return held(before).some((grant) =>
    grant.capabilities.some((capability) =>
      grant.repositories === "all"
        ? !covers(grant, capability, undefined)
        : grant.repositories.some(
            (repoId) => !covers(grant, capability, repoId),
          ),
    ),
  );
}
