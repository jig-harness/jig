/** GitHub comments count when the author owns the credential or can write to the repository. */
import { VOUCHED_ASSOCIATIONS } from "../../../../plugin/shared/author-association.ts";
import { isGithubLogin } from "../../../../plugin/shared/forge-logins.ts";
import { ghRepoEnvFor } from "../../../../plugin/shared/gh-repo-env.ts";
import { isRecord, valueAt } from "../../../../plugin/shared/guards.ts";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { ghRunFailure } from "../../../../plugin/shared/outbound/github.ts";
import {
  diskPermissionStore,
  PERMISSION_TTL_MS,
  permissionReuse,
  type PermissionStore,
} from "./permission-cache.ts";
import { authorLogin } from "./drive/trusted-automation.ts";
import { ghCall } from "../../../../plugin/shared/proc.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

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
  /** Failures that stop the caller's whole read, such as a rate-limit refusal. */
  propagatePermissionError?: (error: unknown) => boolean;
  /**
   * Where permissions are kept between reads (`permission-cache.ts`); the
   * forge cache directory by default, `null` to keep none. Answers are kept
   * under the host and credential `env` names, so a `readPermission` that
   * sends anywhere else passes `null`.
   */
  permissionStore?: PermissionStore | null;
  /**
   * Awaited before each permission request this trust sends — never for an
   * answer the store or a prior lookup already holds — and an error it
   * throws stops the lookup and propagates to the caller, so a spender can
   * refuse the request before it starts. It may return an after-request
   * callback, run once the request has ended whatever its answer: the
   * transport has killed and witnessed its subprocess dead by then, so the
   * request was either sent or never will be, which is what a caller
   * holding a spend reservation for it needs to know.
   */
  beforeRequest?: () => Promise<(() => void) | undefined>;
}

/**
 * Whether `login` is a GitHub App's bot account. The collaborators endpoint
 * refuses every such login as no user, so its repository write permission
 * cannot be read, and only the adapter's own read-back can attest its writes.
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
  // The collaborators endpoint refuses every app bot login, so its permission
  // cannot be read: an unreadable answer, never a settled "cannot write".
  if (isAppBotLogin(login)) return null;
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
 * Whether a refused permission read says the login is no user account, as a
 * deleted user is. That is a settled "cannot write", not an unreadable answer;
 * an app bot never reaches this read, since its permission cannot be read.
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

/** One login's answer within a read; pending and unreadable answers do not expire. */
interface Held {
  writer: Promise<boolean | null>;
  expiresAt: number;
}
export type RepositoryAuthorTrust = (
  login: string,
  association: string,
  self?: string | null,
  /** The account's type as a GraphQL listing names it (`__typename`), when known. */
  accountType?: string,
) => Promise<boolean | null>;

/**
 * Resolve comment author permissions for one read. Share pending and finished
 * answers per login, including unreadable answers; an answered permission is
 * held no longer than `PERMISSION_TTL_MS` from when it was read, however long
 * the read lasts. A permission kept from an
 * earlier read of the repository under the same credential key is reused while it
 * is fresh (`permission-cache.ts`); an app's bot permission cannot be read
 * at all, so it answers unreadable without asking. A bot is known by its
 * `[bot]` suffix or, as GraphQL names it without one, by its `Bot` type.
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
    beforeRequest,
    propagatePermissionError,
    ...credential
  } = options;
  const reuse = permissionReuse(
    repo,
    permissionStore,
    () => permissionEnv(repo, credential.env) ?? process.env,
  );
  const budgetSec = Number.isFinite(timeoutSec) ? Math.min(timeoutSec, 20) : 20;
  const writerByLogin = new Map<string, Held>();
  // Every lookup receives its own bounded deadline. A tick can encounter a
  // new author long after it started, so a shared deadline would silently
  // turn that author's permission into a negative answer.
  const inSlot = lookupSlots(4);
  async function check(login: string, held: Held): Promise<boolean | null> {
    if (credential.signal?.aborted === true) return null;
    // Outside the try: a stop a spender raises before the request is a stop
    // of the whole read, not an unreadable permission.
    const after = await beforeRequest?.();
    try {
      const permission = await readPermission(repo, login, {
        ...credential,
        timeoutSec: Math.min(10, budgetSec),
      });
      if (permission === null) return null;
      reuse.keep(login, permission);
      held.expiresAt = currentMs() + PERMISSION_TTL_MS;
      return WRITE_PERMISSIONS.has(permission);
    } catch (error) {
      if (propagatePermissionError?.(error)) throw error;
      swallow(error, "GitHub repository permission could not be read");
      return null;
    } finally {
      after?.();
    }
  }
  function lookup(login: string): Held | null {
    const kept = reuse.kept(login);
    if (kept !== undefined)
      return {
        writer: Promise.resolve(WRITE_PERMISSIONS.has(kept.permission)),
        expiresAt: kept.expiresAt,
      };
    if (budgetSec <= 0) return null;
    const held: Held = { writer: Promise.resolve(null), expiresAt: Infinity };
    held.writer = inSlot(() => check(login, held));
    // A lookup that stopped rather than answered is not held: the next
    // caller reads again, so a refusal a later probe lifts does not turn
    // the author's permission unreadable for the rest of the read.
    held.writer.catch(() => {
      held.expiresAt = 0;
    });
    return held;
  }
  return async (listed, association, self = null, accountType) => {
    // GraphQL names an app's bot without its suffix, as it would a person of
    // that name: the suffix goes on before the login is compared with anyone.
    const login = authorLogin(accountType ?? "", listed);
    if (isTrustedAuthor(login, association, self)) return true;
    if (login === "") return false;
    // An app bot's permission cannot be read, whichever credential reads it:
    // answering `false` would call the same comment a verified non-writer here
    // and unreadable through the adapter's own read-back.
    if (isAppBotLogin(login)) return null;
    const normalized = login.toLowerCase();
    const known = writerByLogin.get(normalized);
    const held =
      known !== undefined && currentMs() < known.expiresAt
        ? known
        : lookup(login);
    if (held === null) return null;
    writerByLogin.set(normalized, held);
    return held.writer;
  };
}

/** Run lookups `width` at a time: each waits for the one before it in its slot. */
function lookupSlots(width: number) {
  const slots: Array<Promise<unknown>> = Array.from({ length: width }, () =>
    Promise.resolve(),
  );
  let next = 0;
  return <T>(run: () => Promise<T>): Promise<T> => {
    const slot = next;
    next = (slot + 1) % width;
    const result = (slots[slot] ?? Promise.resolve()).then(run);
    // A rejected run answers its own caller only: the slot's chain continues
    // from a settled promise, so a refusal never poisons the lookups after it.
    slots[slot] = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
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
  const accountType = valueAt(comment, "author", "__typename");
  const own = comment.viewerDidAuthor === true;
  const authorRepositoryWriter = await trusted(
    author,
    typeof association === "string" ? association : "",
    own ? author : self,
    ...(typeof accountType === "string" && !own ? [accountType] : []),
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
