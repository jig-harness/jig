// Scope: where a namespace's registry is, decided only from trusted forge or
// operator configuration, never from the checkout (`OP-ID-11`, discovery),
// and which subjects that registry holds.
import { authorityUnverified, type Refusal } from "./refusals.ts";
import { branchProblem, idProblem, type SourceSubject } from "./subjects.ts";

export type RegistryProvenance =
  | "forge-convention"
  | "forge-property"
  | "operator-config";

export interface RegistryLocation {
  forgeId: string;
  /** The name of the namespace the registry covers, as the forge shows it. */
  owner: string;
  /** The stable ID of that namespace: the registry holds its repositories only. */
  ownerId: string;
  repository: string;
  branch: string;
  /**
   * The tracker instances whose namespaces this registry holds; may be empty.
   * Only operator configuration or a forge property may list any: the
   * convention says nothing about who owns a tracker.
   */
  trackerInstanceIds: string[];
  provenance: RegistryProvenance;
}

/** A location as its source reported it, provenance unchecked. */
export type RegistryCandidate = Omit<RegistryLocation, "provenance"> & {
  provenance: string;
};

/** Trusted provenances, the strongest first: operator configuration, the forge custom property, the naming convention. */
const PRECEDENCE: readonly string[] = [
  "operator-config",
  "forge-property",
  "forge-convention",
];

/** The repository the naming convention expects under each owner. */
export const CONVENTION_REPOSITORY = ".jig-hub-authority";

/** How a refusal's reason starts when the owner has no conventional registry, as
 * far as the credential can see. Every other failure leaves that open. */
export const NO_REGISTRY = "registry-absent";

const ID_FIELDS = ["forgeId", "owner", "ownerId", "repository"] as const;

const REGISTRY_FIELDS = [...ID_FIELDS, "branch"] as const;

/** Why `location` cannot list its tracker instances, or null when it can. */
function trackerListProblem(location: RegistryCandidate): string | null {
  const ids: unknown = location.trackerInstanceIds;
  if (!Array.isArray(ids)) return "its trackerInstanceIds is not a list";
  if (ids.length > 0 && location.provenance === "forge-convention")
    return "a convention location cannot name tracker instances: only operator configuration or a forge property can";
  for (const id of ids) {
    const problem = idProblem(id);
    if (problem !== null) return `a tracker instance ID ${problem}`;
  }
  return new Set(ids).size === ids.length
    ? null
    : "its trackerInstanceIds names an instance twice";
}

/** Why `location` cannot name a registry, or null when it can. */
export function locationProblem(location: RegistryCandidate): string | null {
  if (!PRECEDENCE.includes(location.provenance))
    return `its provenance ${JSON.stringify(location.provenance)} is not trusted`;
  for (const field of ID_FIELDS) {
    const problem = idProblem(location[field]);
    if (problem !== null) return `its ${field} ${problem}`;
  }
  const branch = branchProblem(location.branch);
  if (branch !== null) return `its branch ${branch}`;
  const trackers = trackerListProblem(location);
  if (trackers !== null) return trackers;
  return location.provenance === "forge-convention" &&
    location.repository !== CONVENTION_REPOSITORY
    ? `a convention location must name ${CONVENTION_REPOSITORY}`
    : null;
}

/** Whether two lists, each free of repeats, hold the same IDs in any order. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const ids = new Set(a);
  return a.length === b.length && b.every((id) => ids.has(id));
}

function sameRegistry(a: RegistryCandidate, b: RegistryCandidate): boolean {
  return (
    REGISTRY_FIELDS.every((field) => a[field] === b[field]) &&
    sameIds(a.trackerInstanceIds, b.trackerInstanceIds)
  );
}

/**
 * Why `subject` lies outside the registry at `location`, or null when the
 * registry holds it: a repository of the namespace the registry covers, or a
 * namespace of a tracker instance it lists. A registry never answers for a
 * subject it does not hold, so its silence cannot prove that subject unmanaged.
 */
export function coverageProblem(
  location: RegistryLocation,
  subject: SourceSubject,
): string | null {
  if (subject.kind === "tracker")
    return Array.isArray(location.trackerInstanceIds) &&
      location.trackerInstanceIds.includes(subject.trackerInstanceId)
      ? null
      : `the registry holds no namespace of tracker instance ${subject.trackerInstanceId}`;
  if (subject.forgeId !== location.forgeId)
    return `the subject is on forge ${subject.forgeId}, the registry on ${location.forgeId}`;
  return subject.ownerId === location.ownerId
    ? null
    : `the subject belongs to namespace ${subject.ownerId}, the registry covers ${location.ownerId}`;
}

/**
 * The registry the trusted candidates name. A candidate of any other
 * provenance (the checkout's) is ignored; with no trusted one left, or with
 * an invalid one, or with two trusted ones that name different registries,
 * nothing is proven. Precedence decides which provenance the answer reports.
 */
export function resolveRegistryLocation(input: {
  candidates: readonly RegistryCandidate[];
}): RegistryLocation | Refusal {
  const trusted = input.candidates
    .filter((candidate) => PRECEDENCE.includes(candidate.provenance))
    .sort(
      (a, b) =>
        PRECEDENCE.indexOf(a.provenance) - PRECEDENCE.indexOf(b.provenance),
    );
  const best = trusted[0];
  if (best === undefined)
    return authorityUnverified(
      "registry-undiscovered: no operator configuration or forge setting names a registry",
    );
  for (const candidate of trusted) {
    const problem = locationProblem(candidate);
    if (problem !== null)
      return authorityUnverified(`registry-location-invalid: ${problem}`);
  }
  if (trusted.some((candidate) => !sameRegistry(candidate, best)))
    return authorityUnverified(
      "registry-ambiguous: trusted configuration names more than one registry",
    );
  const { forgeId, owner, ownerId, repository, branch } = best;
  return {
    forgeId,
    owner,
    ownerId,
    repository,
    branch,
    trackerInstanceIds: [...best.trackerInstanceIds],
    provenance: best.provenance as RegistryProvenance,
  };
}
