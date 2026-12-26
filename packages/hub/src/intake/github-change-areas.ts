// Scope: the governed read of a repository's change-area catalog at the base
// commit of one pinned comparison: `.config/jig.yaml` names the catalog
// (`drive.change_areas_catalog`), and both files are read at that commit. The
// commit is immutable, so the answer belongs to that comparison and to no
// later one.
import {
  type ChangeAreaFacts,
  catalogPath,
  changeAreaFacts,
  type Declaration,
  declaration,
} from "../core/change-areas.ts";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { object } from "../server/wire.ts";
import { visibleRepository } from "./github-base.ts";
import type { ChangedFiles } from "./github-changed-files.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import { answerErrors, missing } from "./graphql.ts";
import type { PageReader } from "./read.ts";

const CHANGE_AREAS_QUERY = `query JigChangeAreas($owner: String!, $name: String!, $file: String!) {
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

/** A file's text at a commit, `null` when the commit has none, or `undefined`
 * when the answer cannot be trusted or holds only part of the file. */
async function fileAt(
  pages: PageReader,
  repository: GithubRepository,
  file: string,
): Promise<string | null | undefined> {
  const { owner, name } = repository;
  const answer = await pages.page({
    operation: "JigChangeAreas",
    query: CHANGE_AREAS_QUERY,
    variables: { owner, name, file },
  });
  if (!answer.ok) return undefined;
  const found = visibleRepository(answer.value, repository);
  if (!found || !("file" in found)) return undefined;
  const errors = answerErrors(answer.value);
  if (errors.some((error) => !missing(error, ["repository", "file"])))
    return undefined;
  if (errors.length > 0 || found.file === null) return null;
  const blob = object(found.file);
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
  const configText = await fileAt(
    pages,
    repository,
    `${baseSha}:.config/jig.yaml`,
  );
  const path = measureLoopWork(() => catalogPath(configText));
  if (typeof path !== "object") return path;
  const catalogText = await fileAt(
    pages,
    repository,
    `${baseSha}:${path.path}`,
  );
  return measureLoopWork(() => declaration(catalogText));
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
  return measureLoopWork(() => changeAreaFacts(declared, files, baseSha));
}

/** Whether a comparison's areas wait for a read that failed. */
export const areasUnread = ({ areas }: Pick<ChangedFiles, "areas">) =>
  !areas ||
  (areas.state === "unknown" && areas.reason === "declaration-unread");
