// Scope: what the groups a provider verified at sign-in give: the mapping of
// the running Hub applied to them. Each mapped group is a part of its own.
import type { ViewerCapability } from "@jig/protocol/contract";
import { uniqueSorted } from "./sorted.ts";
import type { FleetScope } from "./ports.ts";

export interface GroupGrant {
  /** The value the provider sends for the group. */
  readonly group: string;
  /** `all` is every repository the Hub serves when a request is decided. */
  readonly repositories: "all" | readonly string[];
  readonly capabilities: readonly ViewerCapability[];
  readonly fleetScope: Extract<FleetScope, "none" | "all">;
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
};

export function groupAccess(
  grants: readonly GroupGrant[],
  served: () => readonly string[],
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
            repositories: repositories === "all" ? served() : repositories,
          },
        ];
      }),
  };
}
export type GroupAccess = ReturnType<typeof groupAccess>;

/** Whether the mapping gives these groups less than `before` did. */
export function narrows(
  before: readonly GroupGrant[],
  after: readonly GroupGrant[],
  groups: readonly string[],
): boolean {
  const held = (mapping: readonly GroupGrant[]) =>
    mapping.filter(({ group }) => groups.includes(group));
  const now = held(after);
  const covers = (
    grant: GroupGrant,
    capability: ViewerCapability,
    repoId: string | undefined,
  ) =>
    now.some(
      (other) =>
        other.capabilities.includes(capability) &&
        (grant.fleetScope === "none" || other.fleetScope === "all") &&
        (other.repositories === "all" ||
          (repoId !== undefined && other.repositories.includes(repoId))),
    );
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
