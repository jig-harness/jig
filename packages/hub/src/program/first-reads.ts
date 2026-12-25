// Scope: the first full reads of every configured GitHub repository. Those of
// one owner share the allowance of its credential, so they share one order.
import {
  createFirstReads,
  type FirstReadOptions,
  type GithubReader,
  type ReadFirst,
} from "../intake/index.ts";
import { type RecoveredHubStorage, repoPartition } from "../storage/index.ts";
import { GITHUB_FORGE, type SourcesConfig } from "./sources-config.ts";

export function firstReadsOf(
  github: SourcesConfig["github"],
  reader: GithubReader | undefined,
  options: Pick<
    FirstReadOptions<never>,
    "nowMs" | "onDefect" | "refresher" | "serves"
  > & {
    readonly storage: Pick<
      RecoveredHubStorage,
      "firstPullReads" | "pendingSourceRefreshes"
    >;
  },
): ReadFirst | undefined {
  if (!github || !reader) return undefined;
  const { storage, nowMs } = options;
  return createFirstReads({
    ...options,
    reader,
    repositories: github.repositories.map((repository) => ({
      ...repository,
      partition: repoPartition(GITHUB_FORGE, repository.repositoryId),
    })),
    waiting: ({ partition, owner, name, takeOverAuthors }) =>
      storage.firstPullReads(
        partition,
        `${owner}/${name}`,
        nowMs(),
        takeOverAuthors,
      ),
  });
}
