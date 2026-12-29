// Scope: what a viewer may do, asked as (repository, capability) pairs. Access
// has one part for the per-person grant and one for each mapped provider group.
// Two parts never add up to a pair that neither gives, so whatever serves a
// viewer asks here and never combines the lists of an access itself.
import type { ViewerCapability } from "@jig/protocol/contract";
import type { ExportCollection } from "@jig/protocol/hub-export";
import { uniqueSorted } from "./sorted.ts";
import type { AccessPart, ViewerAccess } from "./ports.ts";

export type HeldAccess = Pick<
  ViewerAccess,
  "repositories" | "capabilities" | "fleetScope" | "visibleHostIds" | "parts"
>;
type Reach = Pick<HeldAccess, "repositories" | "parts">;

const FLEET = ["health.read", "fleet.read"] as const;

const holdsAny = (
  { capabilities }: Pick<AccessPart, "capabilities">,
  asked: readonly ViewerCapability[],
) => asked.some((capability) => capabilities.includes(capability));

/** Whether any part gives the capability, for some repository or for none. */
export const holds = (
  { capabilities }: Pick<HeldAccess, "capabilities">,
  capability: ViewerCapability,
): boolean => capabilities.includes(capability);

/** Whether any part shows the machines of the fleet. */
export const readsFleet = (access: Pick<HeldAccess, "capabilities">) =>
  holdsAny(access, FLEET);

/** Whether this is somebody who may set up teams: a person, one of whose parts
 * gives the right together with every machine there is. So no team ever shows
 * its writer a machine that they did not see before. */
export const configuresTeams = ({
  principalKind,
  ...access
}: Pick<HeldAccess, "capabilities" | "fleetScope"> & {
  readonly parts?: readonly Pick<AccessPart, "capabilities" | "fleetScope">[];
  readonly principalKind: ViewerAccess["principalKind"];
}): boolean =>
  principalKind === "human" &&
  (access.parts ?? [access]).some(
    (part) =>
      part.capabilities.includes("teams.configure") &&
      part.fleetScope === "all" &&
      readsFleet(part),
  );

/** Whether one part gives this capability for this repository. */
export const holdsOn = (
  access: Pick<HeldAccess, "repositories" | "capabilities" | "parts">,
  capability: ViewerCapability,
  repoId: string,
): boolean =>
  (access.parts ?? [access]).some(
    (part) =>
      part.capabilities.includes(capability) &&
      part.repositories.includes(repoId),
  );

/** Whether the viewer may both read and operate work of this repository. */
export const operatesOn = (
  access: Parameters<typeof holdsOn>[0],
  repoId: string,
): boolean =>
  holdsOn(access, "work.operate", repoId) &&
  holdsOn(access, "work.read", repoId);

/** The repositories for which some part gives one of these capabilities.
 * Access without parts is one grant: its operation has checked the capability. */
export const repositoriesWith = (
  { repositories, parts }: Reach,
  ...capabilities: readonly ViewerCapability[]
): readonly string[] =>
  parts
    ? [
        ...new Set(
          parts
            .filter((part) => holdsAny(part, capabilities))
            .flatMap((part) => part.repositories),
        ),
      ]
    : repositories;

/** The hosts whose facts the viewer may read beside work of this repository. */
export const hostsOn = (
  { visibleHostIds, parts }: Pick<HeldAccess, "visibleHostIds" | "parts">,
  repoId: string,
): readonly string[] =>
  parts
    ? parts
        .filter(({ repositories }) => repositories.includes(repoId))
        .flatMap((part) => part.visibleHostIds)
    : visibleHostIds;

/** The host scope that applies to work of this repository. */
export const fleetScopeOn = (
  { fleetScope, parts }: Pick<HeldAccess, "fleetScope" | "parts">,
  repoId: string,
): AccessPart["fleetScope"] =>
  parts
    ? widestFleet(
        parts.filter(({ repositories }) => repositories.includes(repoId)),
      )
    : fleetScope;

const widestFleet = (
  parts: readonly Pick<AccessPart, "fleetScope">[],
): AccessPart["fleetScope"] =>
  parts.some(({ fleetScope }) => fleetScope === "all")
    ? "all"
    : (parts.find(({ fleetScope }) => fleetScope !== "none")?.fleetScope ??
      "none");

/** The union of these parts, for what they give together and nothing more. */
export function joined(parts: readonly AccessPart[]): AccessPart {
  const all = <T extends string>(list: (part: AccessPart) => readonly T[]) =>
    uniqueSorted(parts.flatMap(list));
  return {
    repositories: all((part) => part.repositories),
    capabilities: all((part) => part.capabilities),
    fleetScope: widestFleet(parts),
    visibleHostIds: all((part) => part.visibleHostIds),
  };
}

/** The access as the parts that show hosts give it, for a view of machines.
 * One part must give both the capability and the hosts. No repository of
 * another part is in it. */
export const fleetAccess = <A extends HeldAccess>(access: A): A | undefined =>
  machinesOf(access, ({ fleetScope }) => fleetScope !== "none");

/** The access as the parts that show the whole fleet give it. */
export const wholeFleetAccess = <A extends HeldAccess>(
  access: A,
): A | undefined =>
  machinesOf(access, ({ fleetScope }) => fleetScope === "all");

/** The access as the parts that show this machine give it. What else the
 * machine does, for a repository of another part, is not in it. */
export const hostAccess = <A extends HeldAccess>(
  access: A,
  hostId: string,
): A | undefined =>
  machinesOf(access, ({ visibleHostIds }) => visibleHostIds.includes(hostId));

function machinesOf<A extends HeldAccess>(
  access: A,
  shows: (part: Pick<AccessPart, "fleetScope" | "visibleHostIds">) => boolean,
): A | undefined {
  if (!access.parts)
    return readsFleet(access) && shows(access) ? access : undefined;
  const parts = access.parts.filter((part) => readsFleet(part) && shows(part));
  return parts.length ? { ...access, ...joined(parts), parts } : undefined;
}

/** The access as far as the viewer may export this collection with it, or
 * undefined for nothing of it. Decided here for every step of an export.
 * A repository needs both the right to export it and the right to read it. A
 * token can outlive the grant that named its repositories. The machines of a
 * part come only if that part exports, or gives such a repository. Usage needs
 * a repository that also gives the right to read health. Settings and
 * teams are the whole Hub's, so one part has to give all their rights. */
export function exportAccess<A extends HeldAccess>(
  access: A,
  collection: ExportCollection,
): A | undefined {
  if (collection === "settings" || collection === "teams")
    return (access.parts ?? [access]).some(
      (part) =>
        holds(part, "hub.export") &&
        holds(part, "teams.configure") &&
        wholeFleetAccess(part),
    )
      ? access
      : undefined;
  const given = repositoriesWith(access, "hub.export");
  const parts = access.parts?.flatMap((part) => {
    const repositories = part.repositories.filter((one) => given.includes(one));
    return repositories.length || holds(part, "hub.export")
      ? [{ ...part, repositories }]
      : [];
  });
  const cut = parts ? { ...access, ...joined(parts), parts } : access;
  const mayRead =
    collection === "health"
      ? holds(cut, "health.read")
      : readableIn(cut).some(
          (repoId) => collection !== "usage" || showsUsage(cut, repoId),
        );
  return holds(cut, "hub.export") && mayRead ? cut : undefined;
}

const readableIn = (access: HeldAccess): readonly string[] =>
  holds(access, "work.read") ? repositoriesWith(access, "work.read") : [];

/** Whether the viewer may know the tokens and the cost of an attempt in this
 * repository. Work does not show them, only Health does. */
export const showsUsage = (
  access: Parameters<typeof holdsOn>[0],
  repoId: string,
): boolean => holdsOn(access, "health.read", repoId);

/** The repositories whose work is in this viewer's export without its usage,
 * for want of `health.read`. */
export function usageWithheld(access: HeldAccess): readonly string[] {
  const cut = exportAccess(access, "work");
  return cut
    ? readableIn(cut).filter((repoId) => !showsUsage(cut, repoId))
    : [];
}

/** Whether every pair and host of `current` was already in `previous`. */
export const within = (current: HeldAccess, previous: HeldAccess): boolean =>
  (current.parts ?? [current]).every((part) =>
    part.capabilities.every(
      (capability) =>
        holds(previous, capability) &&
        part.repositories.every(
          (repoId) =>
            holdsOn(previous, capability, repoId) &&
            part.visibleHostIds.every((hostId) =>
              hostsOn(previous, repoId).includes(hostId),
            ),
        ),
    ),
  );
