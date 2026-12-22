// Scope: the registry an owner keeps by the naming convention, for an owner
// the operator's configuration names no registry of (`OP-ID-11`, discovery).
// GitHub says where its default branch is; the owner's stable ID decides
// whether the answer is about that owner. The convention covers repositories
// only, never a tracker.
import {
  authorityUnverified,
  isRefusal,
  type Refusal,
} from "../../core/source-bindings/refusals.ts";
import {
  CONVENTION_REPOSITORY,
  NO_REGISTRY,
  resolveRegistryLocation,
} from "../../core/source-bindings/registry-location.ts";
import {
  createSourceBindings,
  type SourceBindings,
} from "../../core/source-bindings/service.ts";
import type { CheckpointPublicKey } from "../../core/source-bindings/signing.ts";
import { fieldsOf } from "./answer-fields.ts";
import type { GitHubApi } from "./github-calls.ts";
import { GitHubRefStore } from "./github-ref-store.ts";

const FORGE_ID = "github.com";
const DISCOVERY_MS = 4_000;
/** How long a discovered registry counts before GitHub is asked again whose
 * it is and which branch is its default. */
const DISCOVERED_FOR_MS = 300_000;

export interface ConventionalRegistryOptions {
  readonly api: GitHubApi;
  readonly owner: string;
  readonly ownerId: string;
  readonly nowMs: () => number;
  /** The keys that may sign this owner's registry checkpoints. */
  readonly checkpointKeys: readonly CheckpointPublicKey[];
}

type Registry = ConstructorParameters<typeof GitHubRefStore>[0]["registry"];

async function discover({
  api,
  owner,
  ownerId,
  nowMs,
}: Omit<ConventionalRegistryOptions, "checkpointKeys">): Promise<
  Registry | Refusal
> {
  const answer = await api.rest({
    path: `repos/${encodeURIComponent(owner)}/${CONVENTION_REPOSITORY}`,
    signal: new AbortController().signal,
    deadlineAt: nowMs() + DISCOVERY_MS,
  });
  if (!answer.ok && answer.failure.code === "not-found")
    return authorityUnverified(
      `${NO_REGISTRY}: there is no ${owner}/${CONVENTION_REPOSITORY} that this credential can see`,
    );
  if (!answer.ok)
    return authorityUnverified(
      `registry-undiscovered: ${CONVENTION_REPOSITORY} could not be read (${answer.failure.code})`,
    );
  const found = fieldsOf(JSON.parse(answer.value.body));
  const holder = fieldsOf(found?.owner);
  if (
    !Number.isSafeInteger(found?.id) ||
    found?.name !== CONVENTION_REPOSITORY ||
    String(holder?.id) !== ownerId ||
    typeof found.default_branch !== "string"
  )
    return authorityUnverified(
      "registry-undiscovered: the conventional repository is not the configured owner's",
    );
  const location = resolveRegistryLocation({
    candidates: [
      {
        forgeId: FORGE_ID,
        owner,
        ownerId,
        repository: CONVENTION_REPOSITORY,
        branch: found.default_branch,
        trackerInstanceIds: [],
        provenance: "forge-convention",
      },
    ],
  });
  if (isRefusal(location)) return location;
  return { location, repositoryId: String(found.id), rulesetAttestations: [] };
}

export interface ConventionalRegistry
  extends Pick<SourceBindings, "covers" | "verify"> {
  /** Whether GitHub shows one now. A refusal leaves that open, also for one
   * that this Hub verified before and cannot see any more. */
  shown(): Promise<boolean | Refusal>;
}

const sameRegistry = (one: Registry, other: Registry) =>
  one.repositoryId === other.repositoryId &&
  one.location.branch === other.location.branch;

/** The bindings of the owner's conventional registry. It is looked for at the
 * first verification, and again after one that did not find it or once the
 * answer is old. The service over the first one found is kept, because it
 * remembers the history it verified. A registry that has since moved shows
 * none of that history, so it is refused until the Hub starts again. */
export function conventionalBindings(
  options: ConventionalRegistryOptions,
): ConventionalRegistry {
  const { api, nowMs, checkpointKeys } = options;
  let known: { registry: Registry; service: SourceBindings } | undefined;
  let discovery: Promise<SourceBindings | Refusal> | undefined;
  let foundAtMs = 0;
  async function find(): Promise<SourceBindings | Refusal> {
    const registry = await discover(options);
    // One that this Hub verified before has not become no registry at all.
    if (isRefusal(registry))
      return known && registry.reason.startsWith(NO_REGISTRY)
        ? authorityUnverified(
            "registry-undiscovered: the conventional repository this Hub verified cannot be seen any more",
          )
        : registry;
    known ??= {
      registry,
      service: createSourceBindings({
        store: new GitHubRefStore({ api, registry, nowMs }),
        location: registry.location,
        nowMs,
        checkpointKeys,
      }),
    };
    return sameRegistry(known.registry, registry)
      ? known.service
      : authorityUnverified(
          "registry-moved: the conventional repository or its default branch is another one than this Hub verified",
        );
  }

  return {
    covers: (subject) =>
      subject.kind === "repository" &&
      subject.forgeId === FORGE_ID &&
      subject.ownerId === options.ownerId,
    async shown() {
      const found = await find();
      if (!isRefusal(found)) return true;
      return found.reason.startsWith(NO_REGISTRY) ? false : found;
    },
    async verify(subject, signal) {
      const age = nowMs() - foundAtMs;
      if (discovery === undefined || age < 0 || age >= DISCOVERED_FOR_MS) {
        foundAtMs = nowMs();
        discovery = find();
      }
      const found = await discovery;
      if (!isRefusal(found)) return await found.verify(subject, signal);
      discovery = undefined;
      return found;
    },
  };
}
