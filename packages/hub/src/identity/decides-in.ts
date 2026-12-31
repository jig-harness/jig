// Scope: whether somebody may decide work in the repositories that a question of
// a topic is about, asked for the person on their page and for an agent's token.
import { operatesOn } from "../core/viewer/access.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { GITHUB_FORGE } from "../program/sources-config.ts";
import type { ConfiguredRepository } from "../storage/connection.ts";
import { repoPartition } from "../storage/records.ts";

export function decidesInRepositories(
  repositories: readonly ConfiguredRepository[],
) {
  const repoIds = new Map(
    repositories.map(({ repositoryId, repoId }) => [
      repoPartition(GITHUB_FORGE, repositoryId),
      repoId,
    ]),
  );
  /** A place that this Hub cannot name is one where nobody decides here. */
  return (access: ViewerAccess) => (partitions: readonly string[]) =>
    partitions.every((partition) => {
      const repoId = repoIds.get(partition);
      return repoId !== undefined && operatesOn(access, repoId);
    });
}
