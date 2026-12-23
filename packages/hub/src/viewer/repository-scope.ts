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
