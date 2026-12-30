// Scope: one credential per GitHub owner. Each owner's repositories and
// registry are read with that owner's token file and counted against that
// owner's breaker and budget, so one owner's hold or ended token never stops
// another's reads, and no request for one owner carries another's token.
import type { GitHubApi } from "../adapters/source-bindings/github-calls.ts";
import type {
  GithubReader,
  GithubRepository,
} from "../intake/github-reader.ts";
import type {
  GithubEpicChildren,
  GithubReaderOptions,
} from "../intake/github-reader-types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { RefusedCommand } from "./administration-input.ts";
import { unread } from "../intake/read.ts";
import { scopeNamespace, targetNamespace } from "../intake/targets.ts";
import {
  GITHUB_FORGE,
  ownerTokenFile,
  readToken,
  registryTokenFile,
  type SourcesConfig,
} from "./sources-config.ts";

/** The breaker and budget key of one owner's registry or reads. A shared
 * registry credential keeps the one key it always had. */
export function ownerKey(
  config: Pick<SourcesConfig, "registryTokenFile">,
  base: string,
  ownerId: string,
): string {
  return config.registryTokenFile === undefined ? `${base}.${ownerId}` : base;
}

/** Every key that one kind of read takes, one per credential. */
export function ownerKeys(config: SourcesConfig, base: string): string[] {
  if (config.registryTokenFile !== undefined) return [base];
  return (config.github?.owners ?? []).map(({ ownerId }) =>
    ownerKey(config, base, ownerId),
  );
}

/** The registry API of each owner, made once, and every one made so far by
 * its key. */
export function registryApis<Api extends { readonly api: GitHubApi }>(
  config: SourcesConfig,
  key: string,
  make: (options: { key: string; token: () => string | undefined }) => Api,
): ((ownerId: string) => Api) & { made(): [string, Api][] } {
  const made = new Map<string, Api>();
  const of = (ownerId: string) => {
    const keyOf = ownerKey(config, key, ownerId);
    let one = made.get(keyOf);
    if (!one) {
      const file = registryTokenFile(config, ownerId);
      one = make({ key: keyOf, token: () => readToken(file) });
      made.set(keyOf, one);
    }
    return one;
  };
  return Object.assign(of, { made: () => [...made] });
}

/** The token of the owner of a configured repository. */
export function readsOf(
  config: SourcesConfig,
  ownerId: string,
): () => string | undefined {
  const file = ownerTokenFile(config.github?.owners ?? [], ownerId);
  return () => readToken(file);
}

/** Record policies for the managed branch. Reads of a different default
 * branch can identify that branch without replacing the managed policies. */
export function managedBaseRecorder(
  repositories: readonly GithubRepository[],
  storage: Pick<
    RecoveredHubStorage,
    "recordRepoProviderPolicy" | "recordReviewerBase"
  >,
): NonNullable<GithubReaderOptions["onManagedBase"]> {
  return async (requested, base, observedAtMs) => {
    const repository = repositories.find(
      ({ repositoryId }) => repositoryId === requested.repositoryId,
    );
    if (!repository) return;
    const branch = base?.baseBranch ?? requested.baseBranch;
    if (repository.baseBranch !== undefined && repository.baseBranch !== branch)
      return;
    await storage.recordRepoProviderPolicy(
      `${repository.owner}/${repository.name}`,
      base ? (base.allowedProviders ?? null) : "unread",
      observedAtMs,
    );
    if (base && base.reviewerPolicy !== undefined)
      await storage.recordReviewerBase(
        GITHUB_FORGE,
        repository.repositoryId,
        base.baseBranch,
        base.reviewerPolicy,
        observedAtMs,
      );
  };
}

/** Let one owner's issue read ask the reader that owns a child repository. */
export function createGithubReadersByOwner(
  github: NonNullable<SourcesConfig["github"]>,
  create: (ownerId: string, readChildren: GithubEpicChildren) => GithubReader,
): GithubReader {
  const readChildren: GithubEpicChildren = (...args) =>
    reader.readEpicChildFacts(...args);
  const reader = byOwner(
    new Map(
      github.owners.map(({ ownerId }) => [
        ownerId,
        create(ownerId, readChildren),
      ]),
    ),
    github.repositories,
  );
  return reader;
}

/** One reader per owner, as one. Every request goes to the reader of the
 * repository's owner, and one that no owner reads goes to none. */
export function byOwner(
  readers: ReadonlyMap<string, GithubReader>,
  repositories: readonly GithubRepository[],
): GithubReader {
  const all = [...readers.values()];
  const [first] = all;
  if (!first || all.length === 1) return first as GithubReader;
  const ownerOf = new Map(
    repositories.map(({ repositoryId, ownerId }) => [repositoryId, ownerId]),
  );
  const readerOf = (partition: string, namespace: string | null) =>
    all.find((reader) => reader.subjectOf(partition, namespace)) ?? first;
  const ofRepository = (repositoryId: string) =>
    readers.get(ownerOf.get(repositoryId) ?? "") ?? first;
  const configured = new Map(
    repositories.map((repository) => [repository.repositoryId, repository]),
  );
  return {
    subjectOf: (partition, namespace) =>
      readerOf(partition, namespace).subjectOf(partition, namespace),
    isManaged: (target) =>
      readerOf(target.partition, targetNamespace(target)).isManaged?.(target) ??
      false,
    read: (target, signal, priority) =>
      readerOf(target.partition, targetNamespace(target)).read(
        target,
        signal,
        priority,
      ),
    list: (partition, scope, cursor, signal, openOnly) =>
      readerOf(partition, scopeNamespace(scope)).list(
        partition,
        scope,
        cursor,
        signal,
        openOnly,
      ),
    mergedPulls: (repositoryId, cursor, since, enabled, signal) =>
      ofRepository(repositoryId).mergedPulls(
        repositoryId,
        cursor,
        since,
        enabled,
        signal,
      ),
    releaseInventory: (repositoryId, signal) =>
      ofRepository(repositoryId).releaseInventory(repositoryId, signal),
    followupThreads: (repositoryId, number, mergeSha, signal) =>
      ofRepository(repositoryId).followupThreads(
        repositoryId,
        number,
        mergeSha,
        signal,
      ),
    readEpicChildFacts: (repositoryId, numbers, signal, timeoutMs) =>
      ofRepository(repositoryId).readEpicChildFacts(
        repositoryId,
        numbers,
        signal,
        timeoutMs,
      ),
    readPulls: (repositoryId, targets, signal) =>
      ofRepository(repositoryId).readPulls(repositoryId, targets, signal),
    readMergeability: (requests, signal, onInvalid) => {
      const first = requests[0];
      return first
        ? ofRepository(first.repositoryId).readMergeability(
            requests,
            signal,
            onInvalid,
          )
        : Promise.resolve(unread("outside-scope"));
    },
    openIssues: (repositoryId, cursor, signal) =>
      ofRepository(repositoryId).openIssues(repositoryId, cursor, signal),
    // Only a configured repository, under its own owner, is read, and with
    // that owner's token.
    base: async (repository, signal) => {
      const known = configured.get(repository.repositoryId);
      const reader = readers.get(known?.ownerId ?? "");
      return reader &&
        known?.ownerId === repository.ownerId &&
        known.owner.toLowerCase() === repository.owner.toLowerCase()
        ? await reader.base(repository, signal)
        : unread("outside-scope");
    },
    knownBase: (repository) =>
      ofRepository(repository.repositoryId).knownBase?.(repository),
    knownPolicy: (repository) =>
      ofRepository(repository.repositoryId).knownPolicy?.(repository),
    knownSettings: (repository) =>
      ofRepository(repository.repositoryId).knownSettings?.(repository),
    knownPriorities: (repository) =>
      ofRepository(repository.repositoryId).knownPriorities?.(repository),
    holdLabels: (repositoryId) =>
      ofRepository(repositoryId).holdLabels?.(repositoryId),
    holdLabelsObservedAtMs: (repositoryId) =>
      ofRepository(repositoryId).holdLabelsObservedAtMs?.(repositoryId),
    repoIcon: (repositoryId, signal) =>
      ofRepository(repositoryId).repoIcon?.(repositoryId, signal) ??
      Promise.resolve(unread("outside-scope")),
  };
}

/** A REST reader that sends `repos/<owner>/…` with that owner's API, and
 * refuses a repository of an owner this Hub does not read. */
export function forgeByOwner(
  repositories: readonly GithubRepository[],
  apiOf: (ownerId: string) => Pick<GitHubApi, "rest" | "graphql">,
): Pick<GitHubApi, "rest" | "graphql"> {
  const owners = new Map(
    repositories.map(({ owner, ownerId }) => [owner.toLowerCase(), ownerId]),
  );
  const readerOf = (owner = "") => {
    const ownerId = owners.get(owner.toLowerCase());
    return ownerId === undefined ? undefined : apiOf(ownerId);
  };
  const unread = {
    ok: false,
    failure: {
      code: "unauthorized",
      reason: "no configured owner reads this repository",
    },
  } as const;
  return {
    async rest(request) {
      const [, owner] = /^repos\/([^/]+)\//.exec(request.path) ?? [];
      return (await readerOf(owner)?.rest(request)) ?? unread;
    },
    // A query names nodes, so its caller names the repository beside it.
    async graphql(request) {
      const [owner] = request.repository?.split("/") ?? [];
      return (await readerOf(owner)?.graphql(request)) ?? unread;
    },
  };
}

/** Resolve an administrator's report through the configured repository's reader. */
export function releaseInventoryFor(
  reader: GithubReader | undefined,
  repositories: readonly GithubRepository[] | undefined,
  signal: AbortSignal,
) {
  if (!reader || !repositories) return undefined;
  return async (repo: string) => {
    const repository = repositories.find(
      ({ owner, name }) =>
        `${owner}/${name}`.toLowerCase() === repo.toLowerCase(),
    );
    if (!repository)
      throw new RefusedCommand(
        "not-bound",
        "the GitHub repository is not configured",
      );
    const answer = await reader.releaseInventory(
      repository.repositoryId,
      signal,
    );
    if (!answer.ok)
      throw new RefusedCommand(
        answer.failure.code,
        "the release inventory could not be read",
      );
    return answer.value;
  };
}
