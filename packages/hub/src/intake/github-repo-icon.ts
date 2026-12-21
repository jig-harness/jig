// Scope: read a repository's visual icon from GitHub through the Hub's
// governed reader. Checks `.config/jig.yaml` (`repository.icon`) and all
// conventional paths in one GraphQL read; fetches a single immutable git blob
// over REST only when a PNG is selected.
import {
  isPngBytes,
  isRepoIconDataUrl,
  isSvgBytes,
  MAX_REPO_ICON_BYTES,
  normalizeRepoIconPath,
  repoIconMediaType,
  STANDARD_REPO_ICON_PATHS,
} from "@jig/protocol/repo-icon";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { baseAt } from "./github-base.ts";
import { answerErrors } from "./graphql.ts";
import { type PageReader, type ReadOutcome, unread } from "./read.ts";
import { commitSha, type Json, stableId } from "./values.ts";

export const BLOB_OPERATION = "JigRepoIconBlob";
const MAX_CONFIG_CHARS = 256_000;
const MAX_BASE64_CHARS = Math.ceil(MAX_REPO_ICON_BYTES / 3) * 4;

/** Repository identity fields needed by the icon reader. */
export interface IconRepository {
  readonly repositoryId: string;
  readonly ownerId: string;
  readonly owner: string;
  readonly name: string;
  readonly baseBranch?: string;
}

export interface RepoIconResult {
  /** Commit SHA observed on the base branch when available, for caching. */
  readonly baseSha: string | null;
  /** Validated base64 `data:` URI, or null when no valid icon exists. */
  readonly icon: string | null;
}

const PATH_VAR_DECLS = STANDARD_REPO_ICON_PATHS.map(
  (_, index) => `$p${index}: String!`,
).join(", ");

const PATH_SELECTIONS = STANDARD_REPO_ICON_PATHS.map(
  (_, index) =>
    `p${index}: object(expression: $p${index}) { ... on Blob { oid byteSize isBinary isTruncated text } }`,
).join("\n    ");

/** Reads `.config/jig.yaml` and every conventional icon path in one query. */
const REPO_ICON_QUERY = `query JigRepoIcon($owner: String!, $name: String!, $ref: String!, $config: String!, ${PATH_VAR_DECLS}) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $ref) { target { oid } }
    config: object(expression: $config) { ... on Blob { byteSize isBinary isTruncated text } }
    ${PATH_SELECTIONS}
  }
}`;

/** Reads one custom `repository.icon` path outside the conventional list. */
const REPO_ICON_OBJECT_QUERY = `query JigRepoIconObject($owner: String!, $name: String!, $path: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    icon: object(expression: $path) { ... on Blob { oid byteSize isBinary isTruncated text } }
  }
}`;

const ALLOWED_ICON_FIELDS = new Set([
  "config",
  "icon",
  ...STANDARD_REPO_ICON_PATHS.map((_, index) => `p${index}`),
]);

function visibleRepository(
  data: unknown,
  repository: IconRepository,
): Json | undefined {
  const found = object(object(data)?.repository);
  return found &&
    stableId(found.databaseId) === repository.repositoryId &&
    stableId(object(found.owner)?.databaseId) === repository.ownerId
    ? found
    : undefined;
}

function refPrefix(baseBranch: string | undefined): string {
  return baseBranch === undefined ? "HEAD" : `refs/heads/${baseBranch}`;
}

/**
 * Extract `repository.icon` from `.config/jig.yaml`:
 * - `undefined`: unset or null, so conventional paths are scanned.
 * - `null`: declared but malformed, so no icon is shown (never falls back).
 * - `string`: normalized relative `.svg` or `.png` path.
 */
function configuredIconPath(configBlob: unknown): string | null | undefined {
  const blob = object(configBlob);
  if (
    !blob ||
    blob.isBinary === true ||
    blob.isTruncated !== false ||
    typeof blob.text !== "string" ||
    blob.text.length > MAX_CONFIG_CHARS
  )
    return undefined;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(blob.text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const repository = object(object(parsed)?.repository);
  if (!repository || !Object.hasOwn(repository, "icon")) return undefined;
  const raw = repository.icon;
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === "string" ? normalizeRepoIconPath(raw) : null;
}

function encodeSvgBlob(blob: Json): string | null {
  if (
    blob.isBinary === true ||
    blob.isTruncated !== false ||
    typeof blob.text !== "string"
  )
    return null;
  const bytes = Buffer.from(blob.text, "utf8");
  if (!isSvgBytes(bytes)) return null;
  const uri = `data:image/svg+xml;base64,${bytes.toString("base64")}`;
  return isRepoIconDataUrl(uri) ? uri : null;
}

async function encodePngBlob(
  pages: PageReader,
  repository: IconRepository,
  blob: Json,
): Promise<ReadOutcome<string | null>> {
  const oid = commitSha(blob.oid);
  if (!oid) return ok(null);
  const reply = await pages.page({
    operation: BLOB_OPERATION,
    query: "",
    variables: { owner: repository.owner, name: repository.name, oid },
  });
  if (!reply.ok) return reply;
  const body = object(reply.value.data);
  if (body?.encoding !== "base64" || typeof body.content !== "string")
    return ok(null);
  const compact = body.content.replace(/\s+/g, "");
  if (
    compact.length === 0 ||
    compact.length > MAX_BASE64_CHARS ||
    compact.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
  )
    return ok(null);
  const bytes = Buffer.from(compact, "base64");
  if (!isPngBytes(bytes)) return ok(null);
  const uri = `data:image/png;base64,${bytes.toString("base64")}`;
  return ok(isRepoIconDataUrl(uri) ? uri : null);
}

async function decodeIconBlob(
  pages: PageReader,
  repository: IconRepository,
  path: string,
  rawBlob: unknown,
): Promise<ReadOutcome<string | null>> {
  const blob = object(rawBlob);
  if (!blob) return ok(null);
  const byteSize = blob.byteSize;
  if (
    typeof byteSize !== "number" ||
    !Number.isInteger(byteSize) ||
    byteSize <= 0 ||
    byteSize > MAX_REPO_ICON_BYTES
  )
    return ok(null);
  const media = repoIconMediaType(path);
  if (media === "image/svg+xml") return ok(encodeSvgBlob(blob));
  if (media === "image/png")
    return await encodePngBlob(pages, repository, blob);
  return ok(null);
}

function optionalError(
  error: ReturnType<typeof answerErrors>[number],
): boolean {
  return (
    error.path[0] === "repository" &&
    typeof error.path[1] === "string" &&
    ALLOWED_ICON_FIELDS.has(error.path[1])
  );
}

async function readCustomIcon(
  pages: PageReader,
  repository: IconRepository,
  prefix: string,
  path: string,
): Promise<ReadOutcome<string | null>> {
  const answer = await pages.page({
    operation: "JigRepoIconObject",
    query: REPO_ICON_OBJECT_QUERY,
    variables: {
      owner: repository.owner,
      name: repository.name,
      path: `${prefix}:${path}`,
    },
  });
  if (!answer.ok) return answer;
  const enclosing = visibleRepository(answer.value.data, repository);
  if (!enclosing) return unread("not-visible");
  const errors = answerErrors(answer.value);
  if (errors.some((error) => !optionalError(error)))
    return unread("incomplete-read");
  return await decodeIconBlob(pages, repository, path, enclosing.icon);
}

/** Read the repository's visual icon as a validated base64 `data:` URI. */
export async function readRepositoryIcon(
  pages: PageReader,
  repository: IconRepository,
): Promise<ReadOutcome<RepoIconResult>> {
  const prefix = refPrefix(repository.baseBranch);
  const pathVars = Object.fromEntries(
    STANDARD_REPO_ICON_PATHS.map((path, index) => [
      `p${index}`,
      `${prefix}:${path}`,
    ]),
  );
  const answer = await pages.page({
    operation: "JigRepoIcon",
    query: REPO_ICON_QUERY,
    variables: {
      owner: repository.owner,
      name: repository.name,
      ref: `refs/heads/${repository.baseBranch ?? "HEAD"}`,
      config: `${prefix}:.config/jig.yaml`,
      ...pathVars,
    },
  });
  if (!answer.ok) return answer;
  const enclosing = visibleRepository(answer.value.data, repository);
  if (!enclosing) return unread("not-visible");
  const errors = answerErrors(answer.value);
  if (errors.some((error) => !optionalError(error)))
    return unread("incomplete-read");
  const base = baseAt(enclosing, repository.baseBranch);
  const baseSha = base.ok ? base.value.baseSha : null;
  const configured = configuredIconPath(enclosing.config);
  if (configured === null) return ok({ baseSha, icon: null });
  if (configured !== undefined) {
    const standardIndex = STANDARD_REPO_ICON_PATHS.indexOf(
      configured as (typeof STANDARD_REPO_ICON_PATHS)[number],
    );
    const decoded =
      standardIndex >= 0
        ? await decodeIconBlob(
            pages,
            repository,
            configured,
            enclosing[`p${standardIndex}`],
          )
        : await readCustomIcon(pages, repository, prefix, configured);
    return decoded.ok ? ok({ baseSha, icon: decoded.value }) : decoded;
  }
  for (const [index, path] of STANDARD_REPO_ICON_PATHS.entries()) {
    const rawBlob = enclosing[`p${index}`];
    if (!object(rawBlob)) continue;
    const decoded = await decodeIconBlob(pages, repository, path, rawBlob);
    if (!decoded.ok) return decoded;
    if (decoded.value !== null) return ok({ baseSha, icon: decoded.value });
  }
  return ok({ baseSha, icon: null });
}
