// Scope: the icons of the configured GitHub repositories, for a Hub that reads
// GitHub.
import { createRepoIconStore, type RepoIconStore } from "../intake/index.ts";
import type { SourcesConfig } from "./sources-config.ts";

export function optionalRepoIconStore(
  github: SourcesConfig["github"],
  githubReader: Parameters<typeof createRepoIconStore>[0]["reader"] | undefined,
  nowMs: () => number,
): RepoIconStore | undefined {
  return github && githubReader
    ? createRepoIconStore({
        repositories: github.repositories,
        reader: githubReader,
        nowMs,
      })
    : undefined;
}
