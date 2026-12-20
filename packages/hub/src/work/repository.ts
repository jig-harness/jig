// Scope: the repository a work item belongs to, which decides the viewers that
// may see and stop it.
import type { GithubRepository } from "../intake/github-reader.ts";
import type { RepositoryOfWork } from "./controls.ts";

/** A work ID names its source item: `issue:<tracker>:<repository ID>:<number>`
 * or `pull:<forge>:<repository ID>:<number>`. Only a repository this Hub is
 * configured to read has viewers. */
export function configuredRepositories(
  forge: string,
  repositories: readonly GithubRepository[],
): RepositoryOfWork {
  const names = new Map(
    repositories.map(({ repositoryId, owner, name }) => [
      repositoryId,
      `${owner}/${name}`.toLowerCase(),
    ]),
  );
  return (workId) => {
    const [kind, source, repositoryId = "", number = "", ...more] =
      workId.split(":");
    return (kind === "issue" || kind === "pull") &&
      source === forge &&
      /^[1-9]\d*$/.test(number) &&
      more.length === 0
      ? names.get(repositoryId)
      : undefined;
  };
}
