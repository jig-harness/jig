import type { BoundRepository } from "../adapters/viewer/work-rows.ts";

/** A fleet-wide answer requires an unambiguous grant for each native binding. */
export function coversAllRepositories(
  repositories: readonly BoundRepository[],
  grantedRepositories: readonly string[],
): boolean {
  const names = new Set(repositories.map(({ repoId }) => repoId.toLowerCase()));
  const granted = new Set(
    grantedRepositories.map((name) => name.toLowerCase()),
  );
  return (
    names.size === repositories.length &&
    [...names].every((name) => granted.has(name))
  );
}

/** Whether every name of a boundary is of a bound repository that the grant
 * gives: its stable ID, its name or its work partition. */
export function seesBoundary(
  bound: readonly BoundRepository[],
  grantedRepositories: readonly string[],
  boundary: readonly string[],
): boolean {
  const granted = new Set(
    grantedRepositories.map((name) => name.toLowerCase()),
  );
  const visible = new Set(
    bound
      .filter(({ repoId }) => granted.has(repoId.toLowerCase()))
      .flatMap(({ repositoryId, repoId, workPartition }) => [
        repositoryId,
        repoId.toLowerCase(),
        ...(workPartition ? [workPartition] : []),
      ]),
  );
  return boundary.every((name) => visible.has(name));
}
