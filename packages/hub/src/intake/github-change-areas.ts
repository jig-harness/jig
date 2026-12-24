// Scope: the governed read of a repository's change-area catalog at the base
// commit of one pinned comparison. The commit is immutable, so the answer
// belongs to that comparison and to no later one.
import {
  CHANGE_AREA_CATALOG,
  type ChangeAreaFacts,
  changeAreaFacts,
  type Declaration,
  declaration,
} from "../core/change-areas.ts";
import { object } from "../server/wire.ts";
import { visibleRepository } from "./github-base.ts";
import type { ChangedFiles } from "./github-changed-files.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import { answerErrors } from "./graphql.ts";
import type { PageReader } from "./read.ts";

const CHANGE_AREAS_OPERATION = "JigChangeAreas";

const CHANGE_AREAS_QUERY = `query ${CHANGE_AREAS_OPERATION}($owner: String!, $name: String!, $file: String!) {
  repository(owner: $owner, name: $name) {
    databaseId owner { ... on User { databaseId } ... on Organization { databaseId } }
    file: object(expression: $file) {
      __typename
      ... on Blob { isBinary isTruncated text }
    }
  }
}`;

/** Declarations already read, by repository and base commit. Pulls against
 * the same base share one read; a failed read is asked again. */
export type CatalogCache = Map<string, Declaration>;

const CACHED_CATALOGS = 64;

/** The catalog's text, `null` when the commit has none, or `undefined` when
 * the answer cannot be trusted or holds only part of the file. */
function catalogText(file: unknown): string | null | undefined {
  if (file === null) return null;
  const blob = object(file);
  return blob?.__typename === "Blob" &&
    blob.isBinary === false &&
    blob.isTruncated === false &&
    typeof blob.text === "string"
    ? blob.text
    : undefined;
}

async function readDeclaration(
  pages: PageReader,
  repository: GithubRepository,
  baseSha: string,
): Promise<Declaration> {
  const { owner, name } = repository;
  const answer = await pages.page({
    operation: CHANGE_AREAS_OPERATION,
    query: CHANGE_AREAS_QUERY,
    variables: { owner, name, file: `${baseSha}:${CHANGE_AREA_CATALOG}` },
  });
  if (!answer.ok || answerErrors(answer.value).length > 0)
    return "declaration-unread";
  const found = visibleRepository(answer.value, repository);
  if (!found || !("file" in found)) return "declaration-unread";
  return declaration(catalogText(found.file));
}

/** The change areas of a comparison, counted against the catalog that its
 * base commit declares. A failed read says unknown, never zero. */
export async function readChangeAreas(
  pages: PageReader,
  repository: GithubRepository,
  { baseSha, files }: Pick<ChangedFiles, "baseSha" | "files">,
  cache: CatalogCache = new Map(),
): Promise<ChangeAreaFacts> {
  if (!files) return { state: "unknown", reason: "declaration-unread" };
  const key = `${repository.repositoryId}:${baseSha}`;
  const declared =
    cache.get(key) ?? (await readDeclaration(pages, repository, baseSha));
  if (declared !== "declaration-unread") {
    cache.delete(key);
    if (cache.size >= CACHED_CATALOGS) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, declared);
  }
  return changeAreaFacts(declared, files, baseSha);
}
