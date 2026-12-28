// Scope: whether an offered repository name resolves to the repository the
// work and its repository-scoped targets belong to.
import { sql } from "drizzle-orm/sql";
import {
  type ConfiguredRepository,
  first,
  type Queries,
} from "./connection.ts";
import { parseStoredJson } from "./records.ts";
import { sourceItemOf } from "./work-id.ts";

/** The repository of the stored work: its own repository ID, or the one a
 * trusted read bound its tracker issue to. */
export function workRepositoryId(
  tx: Queries,
  workId: string,
  ref: ReturnType<typeof sourceItemOf>,
): string | undefined {
  const stored = ref
    ? first<{ repo: string | null }>(
        tx,
        sql`SELECT repo FROM source_item WHERE p=${ref.partition} AND item=${ref.item}`,
      )?.repo
    : undefined;
  if (stored) return stored;
  if (ref && workId.startsWith("pull:"))
    return workId.split(":")[2] || undefined;
  return undefined;
}

/** The unique repository ID the Hub configured under the offer's repository
 * name, case-insensitively; undefined when absent or ambiguous. */
export function configuredRepositoryId(
  repositories: readonly ConfiguredRepository[],
  repo: string,
): string | undefined {
  const name = repo.toLowerCase();
  const matches = repositories.filter(
    ({ repoId }) => repoId.toLowerCase() === name,
  );
  return matches.length === 1 ? matches[0]?.repositoryId : undefined;
}

/** Whether the offer's repository ID is the verified repository of the work
 * and of every repository-scoped target it locks. */
export function offerRepositoryMatches(
  tx: Queries,
  workId: string,
  repositoryId: string,
  targets: readonly { readonly kind: string; readonly id: string }[],
): boolean {
  const workRepository = workRepositoryId(tx, workId, sourceItemOf(workId));
  if (workRepository !== repositoryId) return false;
  return targets.every(({ kind, id }) => {
    if (kind !== "branch") return true;
    const [, repository] = parseStoredJson(id) as string[];
    return repository === repositoryId;
  });
}
