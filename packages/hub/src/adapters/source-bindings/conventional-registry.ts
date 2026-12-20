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
  resolveRegistryLocation,
} from "../../core/source-bindings/registry-location.ts";
import {
  createSourceBindings,
  type SourceBindings,
} from "../../core/source-bindings/service.ts";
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
}

async function discover({
  api,
  owner,
  ownerId,
  nowMs,
}: ConventionalRegistryOptions): Promise<SourceBindings | Refusal> {
  const answer = await api.rest({
    path: `repos/${encodeURIComponent(owner)}/${CONVENTION_REPOSITORY}`,
    signal: new AbortController().signal,
    deadlineAt: nowMs() + DISCOVERY_MS,
  });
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
  const registry = {
    location,
    repositoryId: String(found.id),
    rulesetAttestations: [],
  };
  return createSourceBindings({
    store: new GitHubRefStore({ api, registry, nowMs }),
    location,
    nowMs,
  });
}

/** The bindings of the owner's conventional registry. It is looked for at the
 * first verification, and again after one that did not find it or once the
 * answer is old. */
export function conventionalBindings(
  options: ConventionalRegistryOptions,
): Pick<SourceBindings, "covers" | "verify"> {
  const { nowMs } = options;
  let registry: Promise<SourceBindings | Refusal> | undefined;
  let foundAtMs = 0;
  return {
    covers: (subject) =>
      subject.kind === "repository" &&
      subject.forgeId === FORGE_ID &&
      subject.ownerId === options.ownerId,
    async verify(subject) {
      const age = nowMs() - foundAtMs;
      if (registry === undefined || age < 0 || age >= DISCOVERED_FOR_MS) {
        foundAtMs = nowMs();
        registry = discover(options);
      }
      const found = await registry;
      if (!isRefusal(found)) return await found.verify(subject);
      registry = undefined;
      return found;
    },
  };
}
