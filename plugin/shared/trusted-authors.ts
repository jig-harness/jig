/** GitHub comments count when the author owns the credential or can write to the repository. */
import { isGithubLogin } from "./forge-logins.ts";
import { ghRepoEnvFor } from "./gh-repo-env.ts";
import { isRecord, valueAt } from "./guards.ts";
import { swallow } from "./errors.ts";
import { ghRunFailure } from "./outbound/github.ts";
import { ghCall } from "./proc.ts";

/** Associations used by non-GitHub issue trackers as their membership signal. */
const TRUSTED_TRACKER_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

export function isTrustedTrackerAssociation(association: string): boolean {
  return TRUSTED_TRACKER_ASSOCIATIONS.has(association);
}

/** Associations the hub's copy weighs; not proof of repository write access. */
export const TRUSTED_ASSOCIATIONS = TRUSTED_TRACKER_ASSOCIATIONS;

/**
 * Whether `login` names a bot account: GitHub appends `[bot]` to an App's
 * login. A bot's `author_association` is `NONE` for every reader, so a rule
 * that trusts associations alone reads a bot's comment as untrusted; one that
 * has to judge an author without knowing its own identity asks this beside the
 * association.
 */
export function isBotAuthor(login: string | null | undefined): boolean {
  return typeof login === "string" && login.endsWith("[bot]");
}

/**
 * GitHub computes author association server-side. It describes the author's
 * relationship to the repository or organization and can include readers.
 * Repository write access needs separate permission evidence.
 */
export function isTrustedAuthor(
  login: string,
  _association: string,
  self: string | null,
  repositoryWriter = false,
): boolean {
  return (
    login !== "" &&
    ((self !== null && login.toLowerCase() === self.toLowerCase()) ||
      repositoryWriter)
  );
}

interface PermissionRead {
  timeoutSec?: number;
  cwd?: string;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
}

interface TrustOptions extends PermissionRead {
  readPermission?: (
    repo: string,
    login: string,
    options: PermissionRead,
  ) => Promise<string | null>;
}

export async function readGitHubRepositoryPermission(
  repo: string,
  login: string,
  options: PermissionRead,
): Promise<string | null> {
  const result = await ghCall(
    [
      "api",
      `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
    ],
    {
      ...options,
      ...(options.env === undefined && repo !== "{owner}/{repo}"
        ? { env: ghRepoEnvFor(repo) }
        : {}),
    },
  );
  if (result.code !== 0) {
    swallow(
      ghRunFailure(result),
      "GitHub repository permission could not be verified",
    );
    return null;
  }
  try {
    const permission = valueAt(JSON.parse(result.stdout), "permission");
    return typeof permission === "string" ? permission : null;
  } catch (error) {
    swallow(error, "GitHub repository permission is not JSON");
    return null;
  }
}

/** The login answering a repository-scoped GitHub call. */
export async function readGitHubRepositoryLogin(
  repo: string,
  options: PermissionRead = {},
): Promise<string | null> {
  const result = await ghCall(["api", "user", "--jq", ".login"], {
    ...options,
    timeoutSec: Math.min(options.timeoutSec ?? 10, 10),
    env: options.env ?? ghRepoEnvFor(repo),
  });
  const login = result.stdout.trim();
  if (result.code !== 0) {
    swallow(
      ghRunFailure(result),
      "the GitHub repository credential could not be verified",
    );
    return null;
  }
  return isGithubLogin(login, { bot: true }) ? login : null;
}

const WRITE_PERMISSIONS = new Set(["write", "maintain", "admin"]);

export type RepositoryAuthorTrust = (
  login: string,
  association: string,
  self?: string | null,
) => Promise<boolean | null>;

/**
 * Resolve comment author permissions for one read. Share pending and finished
 * answers per login, including unreadable answers. Each lookup reads a single
 * permission through the governed forge transport under a short deadline.
 */
export function repositoryAuthorTrust(
  repo: string,
  options: TrustOptions = {},
): RepositoryAuthorTrust {
  const {
    readPermission = readGitHubRepositoryPermission,
    timeoutSec = 20,
    ...credential
  } = options;
  const budgetSec = Number.isFinite(timeoutSec) ? Math.min(timeoutSec, 20) : 20;
  const writerByLogin = new Map<string, Promise<boolean | null>>();
  // Every lookup receives its own bounded deadline. A tick can encounter a
  // new author long after it started, so a shared deadline would silently
  // turn that author's permission into a negative answer.
  const slots: Array<Promise<boolean | null>> = Array.from({ length: 4 }, () =>
    Promise.resolve(false),
  );
  let nextSlot = 0;
  async function check(login: string): Promise<boolean | null> {
    if (credential.signal?.aborted === true) return null;
    try {
      const permission = await readPermission(repo, login, {
        ...credential,
        timeoutSec: Math.min(10, budgetSec),
      });
      return permission === null ? null : WRITE_PERMISSIONS.has(permission);
    } catch (error) {
      swallow(error, "GitHub repository permission could not be read");
      return null;
    }
  }
  return async (login, association, self = null) => {
    if (isTrustedAuthor(login, association, self)) return true;
    if (login === "") return false;
    if (budgetSec <= 0) return null;
    const key = login.toLowerCase();
    let writer = writerByLogin.get(key);
    if (writer === undefined) {
      const slot = nextSlot;
      nextSlot = (slot + 1) % slots.length;
      writer = (slots[slot] ?? Promise.resolve(false)).then(() => check(login));
      slots[slot] = writer;
      writerByLogin.set(key, writer);
    }
    return writer;
  };
}

/** A permission verified for this read, carried apart from GitHub's association. */
export interface VerifiedAuthor {
  /** `null` means the repository permission could not be read. */
  authorRepositoryWriter?: boolean | null;
}

/** Annotate a REST or GraphQL comment with the author trust decision for this read. */
export async function verifyGitHubComment<T>(
  comment: T,
  trusted: RepositoryAuthorTrust,
  self: string | null = null,
): Promise<T & VerifiedAuthor> {
  const author =
    valueAt(comment, "user", "login") ?? valueAt(comment, "author", "login");
  const association =
    valueAt(comment, "author_association") ??
    valueAt(comment, "authorAssociation");
  if (!isRecord(comment) || typeof author !== "string" || author === "")
    return comment as T & VerifiedAuthor;
  const authorRepositoryWriter = await trusted(
    author,
    typeof association === "string" ? association : "",
    comment.viewerDidAuthor === true ? author : self,
  );
  return { ...comment, authorRepositoryWriter };
}

/** Verify only comments relevant to the caller's authority check. */
export function verifyGitHubComments<T>(
  comments: readonly T[],
  trusted: RepositoryAuthorTrust,
  shouldVerify: (comment: T) => boolean,
  self: string | null = null,
): Promise<Array<T & VerifiedAuthor>> {
  return Promise.all(
    comments.map((comment) =>
      shouldVerify(comment)
        ? verifyGitHubComment(comment, trusted, self)
        : (comment as T & VerifiedAuthor),
    ),
  );
}

/** Verify a listing produced by the forge without dropping unreadable permissions. */
export function verifyGitHubListing(
  repo: string,
  comments: readonly unknown[],
  self: string | null,
  options?: TrustOptions,
): Promise<unknown[]> {
  return verifyGitHubComments(
    comments,
    repositoryAuthorTrust(repo, options),
    isRecord,
    self,
  );
}
