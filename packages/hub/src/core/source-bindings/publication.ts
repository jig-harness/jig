// Scope: whether one publication may go ahead, from the verified bindings of
// every source it affects: the destination repository, the repository that
// holds the real source branch (a fork or another destination included) and
// each tracker namespace whose items it touches.
import type { ManagedBinding, VerifiedBinding } from "./binding.ts";
import { isCount } from "./mode-record.ts";
import {
  authorityUnverified,
  type Refusal,
  staleGeneration,
} from "./refusals.ts";
import {
  branchProblem,
  idProblem,
  type RepositorySubject,
  type SourceSubject,
  subjectKey,
  type TrackerSubject,
} from "./subjects.ts";

export interface PublicationTarget {
  /** The repository the pull request targets. */
  destination: RepositorySubject;
  /** The repository that holds the branch; its binding governs the branch. */
  source: RepositorySubject;
  branch: string;
  trackerItems: { subject: TrackerSubject; itemId: string }[];
}

export type EntryPoint = "hub" | "dispatcher" | "harness";

/** An instance and generation a local profile or a repository policy claims. */
interface AuthorityClaim {
  instanceId: string;
  authorityGeneration: number;
}

export interface PublicationInput {
  target: PublicationTarget;
  entryPoint: EntryPoint;
  /** The local hub profile; a fresh clone has none. */
  localEnrollment: AuthorityClaim | null;
  /** The protected repository policy's pin; pre-enrollment policy has none. */
  repositoryPolicy: {
    pinnedInstanceId: string;
    authorityGeneration: number;
  } | null;
  /** Sends that may still take effect: any refuses a publication whose sources are all unmanaged. */
  unresolvedSends: number;
}

export interface PublicationAllowed {
  allowed: true;
  mode: "managed" | "unmanaged";
  entryPoint: EntryPoint;
  bindings: VerifiedBinding[];
  verifiedAtMs: number;
}

const ENTRY_POINTS: readonly string[] = ["hub", "dispatcher", "harness"];

function claimProblem(
  label: string,
  claim: AuthorityClaim | null,
): string | null {
  if (claim === null) return null;
  const id = idProblem(claim.instanceId);
  if (id !== null) return `${label} instance ${id}`;
  return isCount(claim.authorityGeneration)
    ? null
    : `${label} generation is not a safe integer >= 0`;
}

function policyClaim(input: PublicationInput): AuthorityClaim | null {
  const policy = input.repositoryPolicy;
  return policy === null
    ? null
    : {
        instanceId: policy.pinnedInstanceId,
        authorityGeneration: policy.authorityGeneration,
      };
}

/** Why the target does not name repositories, a branch and tracker items, or null. */
function targetProblem(target: PublicationTarget): string | null {
  const repositories: SourceSubject[] = [target.destination, target.source];
  if (repositories.some((subject) => subject.kind !== "repository"))
    return "the destination and the source must be repositories";
  const branch = branchProblem(target.branch);
  if (branch !== null) return `the source branch ${branch}`;
  for (const item of target.trackerItems) {
    if ((item.subject as SourceSubject).kind !== "tracker")
      return "a tracker item must name a tracker namespace";
    const problem = idProblem(item.itemId);
    if (problem !== null) return `a tracker item ID ${problem}`;
  }
  return null;
}

/** Why the publication's own fields cannot be checked, or null. */
export function publicationProblem(input: PublicationInput): string | null {
  if (!ENTRY_POINTS.includes(input.entryPoint))
    return "the entry point is not hub, dispatcher or harness";
  const target = targetProblem(input.target);
  if (target !== null) return target;
  if (!isCount(input.unresolvedSends))
    return "the count of unresolved sends is not a safe integer >= 0";
  return (
    claimProblem("the local enrollment", input.localEnrollment) ??
    claimProblem("the repository policy", policyClaim(input))
  );
}

/** Every distinct source the publication affects, destination first. */
export function affectedSubjects(target: PublicationTarget): SourceSubject[] {
  const seen = new Set<string>();
  return [
    target.destination,
    target.source,
    ...target.trackerItems.map((item) => item.subject),
  ].filter((subject) => {
    const key = subjectKey(subject);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What a claim that must name `instance` at each managed generation earns, or null when it does. */
function claimRefusal(
  label: string,
  claim: AuthorityClaim | null,
  instance: string,
  managed: readonly ManagedBinding[],
): Refusal | null {
  if (claim === null)
    return authorityUnverified(
      `${label}-missing: a managed source needs a ${label.replace("-", " ")} that names ${instance}`,
    );
  if (claim.instanceId !== instance)
    return authorityUnverified(
      `${label}-mismatch: it names ${claim.instanceId}, the registry ${instance}`,
    );
  const generations = managed.map((binding) => binding.authorityGeneration);
  if (generations.some((generation) => claim.authorityGeneration > generation))
    return authorityUnverified(
      `${label}-ahead: generation ${claim.authorityGeneration} is past the registry's, so the record is uncertain`,
    );
  if (generations.some((generation) => claim.authorityGeneration < generation))
    return staleGeneration(
      `${label}-stale: generation ${claim.authorityGeneration} is behind the registry's`,
    );
  return null;
}

/** The decision for a publication whose every affected source verified. */
export function decidePublication(
  input: PublicationInput,
  bindings: VerifiedBinding[],
  verifiedAtMs: number,
): PublicationAllowed | Refusal {
  const allowed = (mode: "managed" | "unmanaged"): PublicationAllowed => ({
    allowed: true,
    mode,
    entryPoint: input.entryPoint,
    bindings,
    verifiedAtMs,
  });
  const managed = bindings.filter(
    (binding): binding is ManagedBinding => binding.mode === "managed",
  );
  const instance = managed[0]?.pinnedInstanceId;
  if (instance === undefined) {
    if (input.localEnrollment !== null || input.repositoryPolicy !== null)
      return authorityUnverified(
        "hub-configuration-disagrees: every source is unmanaged, yet a local enrollment or repository policy names a hub",
      );
    if (input.unresolvedSends > 0)
      return authorityUnverified(
        `unresolved-send: ${input.unresolvedSends} send(s) may still take effect, so local publication waits`,
      );
    return allowed("unmanaged");
  }
  if (managed.some((binding) => binding.pinnedInstanceId !== instance))
    return authorityUnverified(
      "managed-sources-disagree: the affected sources are pinned to different instances",
    );
  return (
    claimRefusal(
      "local-enrollment",
      input.localEnrollment,
      instance,
      managed,
    ) ??
    claimRefusal("repository-policy", policyClaim(input), instance, managed) ??
    allowed("managed")
  );
}
