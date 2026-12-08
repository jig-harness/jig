/** GitHub comments count when the author owns the credential or can write to the repository. */
import { VOUCHED_ASSOCIATIONS } from "./author-association.ts";
import { isGithubLogin } from "./forge-logins.ts";
import { ghRepoEnvFor } from "./gh-repo-env.ts";
import { isRecord, valueAt } from "./guards.ts";
import { swallow } from "./errors.ts";
import { ghRunFailure } from "./outbound/github.ts";
import {
  diskPermissionStore,
  keepPermission,
  keptPermission,
  keepsPermissionsOf,
  permissionCredential,
  permissionKey,
  type PermissionStore,
} from "./permission-cache.ts";
import { ghCall } from "./proc.ts";

/** Whether a non-GitHub issue tracker's association is its membership signal. */
export function isTrustedTrackerAssociation(association: string): boolean {
  return VOUCHED_ASSOCIATIONS.has(association);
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
  /**
   * Where permissions are kept between reads (`permission-cache.ts`); the
   * forge cache directory by default, `null` to keep none.
   */
  permissionStore?: PermissionStore | null;
}

/**
 * Whether `login` is a GitHub App's bot account. The collaborators endpoint
 * refuses every such login as no user, so it can never write.
 */
export function isAppBotLogin(login: string): boolean {
  return login.toLowerCase().endsWith("[bot]");
}

function permissionEnv(
  repo: string,
  env: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | undefined {
  return env === undefined && repo !== "{owner}/{repo}"
    ? ghRepoEnvFor(repo)
    : env;
}

export async function readGitHubRepositoryPermission(
  repo: string,
  login: string,
  options: PermissionRead,
): Promise<string | null> {
  if (isAppBotLogin(login)) return "none";
  const env = permissionEnv(repo, options.env);
  const result = await ghCall(
    [
      "api",
      `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
    ],
    { ...options, ...(env === undefined ? {} : { env }) },
  );
  if (result.code !== 0) {
    if (namesNoUser(result.stdout)) return "none";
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

/**
 * Whether a refused permission read says the login is no user account, as an
 * app's bot is. That is a settled "cannot write", not an unreadable answer.
 */
export function namesNoUser(body: string): boolean {
  try {
    const message = valueAt(JSON.parse(body), "message");
    return typeof message === "string" && message.endsWith(" is not a user");
  } catch (error) {
    swallow(error, "the permission refusal is not JSON");
    return false;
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
 * answers per login, including unreadable answers. A permission kept from an
 * earlier read of the repository with the same credential is reused while it
 * is fresh (`permission-cache.ts`); an app's bot is no writer without asking.
 * Each other lookup reads a single permission through the governed forge
 * transport under a short deadline, and keeps what GitHub answered.
 */
export function repositoryAuthorTrust(
  repo: string,
  options: TrustOptions = {},
): RepositoryAuthorTrust {
  const {
    readPermission = readGitHubRepositoryPermission,
    timeoutSec = 20,
    permissionStore = diskPermissionStore(),
    ...credential
  } = options;
  const store = keepsPermissionsOf(repo) ? permissionStore : null;
  let credentialKey: string | null = null;
  const keyOf = (login: string) => {
    if (store === null) return null;
    credentialKey ??= permissionCredential(
      permissionEnv(repo, credential.env) ?? process.env,
    );
    return permissionKey(repo, login, credentialKey);
  };
  const budgetSec = Number.isFinite(timeoutSec) ? Math.min(timeoutSec, 20) : 20;
  const writerByLogin = new Map<string, Promise<boolean | null>>();
  // Every lookup receives its own bounded deadline. A tick can encounter a
  // new author long after it started, so a shared deadline would silently
  // turn that author's permission into a negative answer.
  const slots: Array<Promise<boolean | null>> = Array.from({ length: 4 }, () =>
    Promise.resolve(false),
  );
  let nextSlot = 0;
  async function check(
    login: string,
    key: string | null,
  ): Promise<boolean | null> {
    if (credential.signal?.aborted === true) return null;
    try {
      const permission = await readPermission(repo, login, {
        ...credential,
        timeoutSec: Math.min(10, budgetSec),
      });
      if (permission === null) return null;
      if (key !== null && store !== null)
        keepPermission(store, key, permission);
      return WRITE_PERMISSIONS.has(permission);
    } catch (error) {
      swallow(error, "GitHub repository permission could not be read");
      return null;
    }
  }
  return async (login, association, self = null) => {
    if (isTrustedAuthor(login, association, self)) return true;
    if (login === "" || isAppBotLogin(login)) return false;
    const normalized = login.toLowerCase();
    let writer = writerByLogin.get(normalized);
    if (writer !== undefined) return writer;
    const kept = keyOf(login);
    const permission =
      kept === null || store === null ? undefined : keptPermission(store, kept);
    if (permission !== undefined) {
      writer = Promise.resolve(WRITE_PERMISSIONS.has(permission));
    } else {
      if (budgetSec <= 0) return null;
      const slot = nextSlot;
      nextSlot = (slot + 1) % slots.length;
      writer = (slots[slot] ?? Promise.resolve(false)).then(() =>
        check(login, kept),
      );
      slots[slot] = writer;
    }
    writerByLogin.set(normalized, writer);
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
