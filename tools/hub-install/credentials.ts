// Scope: the GitHub credentials and repository the agents' setup reads. Each
// credential is checked on its own against GitHub, the three are kept
// distinct, and pasted values are staged as private files whose paths, never
// values, reach the privileged step.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  openSync,
  closeSync,
  fchmodSync,
  fchownSync,
  fsyncSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseToken } from "../../packages/protocol/src/token-file.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { STAGING_PREFIX } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface GithubRepositoryIdentity {
  readonly owner: string;
  readonly ownerId: string;
  readonly name: string;
  readonly repositoryId: string;
}

export interface GithubTokens {
  readonly hubRead: string;
  readonly dispatcherRead: string;
  readonly publish: string;
}

export const TOKEN_ROLES = ["hubRead", "dispatcherRead", "publish"] as const;
export type TokenRole = (typeof TOKEN_ROLES)[number];
export const TOKEN_WHAT = {
  hubRead: "hub read token",
  dispatcherRead: "dispatcher read token",
  publish: "publishing token",
} as const satisfies Record<TokenRole, string>;

/** GitHub answered, and not with what was asked for. */
export class GithubRefusal extends HubInstallError {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface ValidatedGithubTokens {
  readonly repository: GithubRepositoryIdentity;
  readonly logins: Readonly<Partial<Record<TokenRole, string>>>;
}

export interface GithubCheckOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const GITHUB_API_ORIGIN = "https://api.github.com";
const SLUG = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;
const TOKEN = /^[\x21-\x7e]{1,4096}$/;
const ID = /^[A-Za-z0-9._-]{1,128}$/;

export function parseRepositorySlug(value: string): {
  readonly owner: string;
  readonly name: string;
} {
  const trimmed = value.trim();
  const match = SLUG.exec(trimmed);
  if (!match?.[1] || !match[2])
    throw new HubInstallError(
      `The repository must be named owner/name: ${JSON.stringify(trimmed)}`,
    );
  return { owner: match[1], name: match[2] };
}

export function checkGithubToken(value: string, what: string): string {
  const token = value.trim();
  if (!TOKEN.test(token))
    throw new HubInstallError(`${what} is not one GitHub token`);
  return token;
}

export function readGithubTokenFile(path: string, what: string): string {
  if (!isAbsolute(path))
    throw new HubInstallError(`${what} file must be an absolute path`);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch (error) {
    swallow(error, "a missing GitHub token file");
    throw new HubInstallError(`${what} file cannot be read: ${path}`);
  }
  if (!stat.isFile())
    throw new HubInstallError(`${what} file is not a regular file: ${path}`);
  if (stat.size > 16_384)
    throw new HubInstallError(`${what} file is too large: ${path}`);
  const stored = parseToken(readFileSync(path, "utf8"));
  if (stored === undefined)
    throw new HubInstallError(`${what} file does not hold one GitHub token`);
  return stored.token;
}

/** Refuse two roles that would use the same credential. */
export function distinctGithubTokens<Tokens extends Partial<GithubTokens>>(
  tokens: Tokens,
): Tokens {
  const named = TOKEN_ROLES.flatMap((role) => {
    const token = tokens[role];
    return token === undefined
      ? []
      : [[role, checkGithubToken(token, `The ${TOKEN_WHAT[role]}`)] as const];
  });
  if (new Set(named.map(([, token]) => token)).size !== named.length)
    throw new HubInstallError(
      "The three GitHub tokens must be different: the hub read, dispatcher read and publishing tokens need credentials of their own",
    );
  return Object.fromEntries(named) as Tokens;
}

function stringField(value: unknown, what: string): string {
  if (typeof value === "string" && ID.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return String(value);
  throw new HubInstallError(`GitHub answered without ${what}`);
}

function recordOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HubInstallError(`GitHub answered with no ${what}`);
  return value as Record<string, unknown>;
}

interface GithubAnswer {
  readonly body: unknown;
  readonly headers: Headers;
}

async function githubGet(
  path: string,
  token: string,
  what: string,
  options: GithubCheckOptions,
): Promise<GithubAnswer> {
  const fetchFn = options.fetch ?? fetch;
  let answer: Response;
  try {
    answer = await fetchFn(`${GITHUB_API_ORIGIN}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (error) {
    swallow(error, "a GitHub request that did not answer");
    throw new HubInstallError(`GitHub did not answer for the ${what}`);
  }
  if (!answer.ok) {
    await answer.body?.cancel();
    throw new GithubRefusal(
      `The ${what} cannot read ${path === "/user" ? "GitHub" : "the repository"} (GitHub answered ${answer.status})`,
      answer.status,
    );
  }
  try {
    return { body: await answer.json(), headers: answer.headers };
  } catch (error) {
    swallow(error, "a GitHub answer that was not JSON");
    throw new HubInstallError(`GitHub answered the ${what} without JSON`);
  }
}

async function tokenLogin(
  token: string,
  what: string,
  options: GithubCheckOptions,
): Promise<string> {
  const { body: raw } = await githubGet("/user", token, what, options);
  const body = recordOf(raw, "user");
  if (typeof body.login !== "string" || body.login === "")
    throw new HubInstallError(`GitHub answered without the login of ${what}`);
  return body.login;
}

interface RepositoryCheck {
  readonly identity: GithubRepositoryIdentity;
  readonly isPrivate: boolean;
  readonly canPush: boolean;
  readonly oauthScopes: string | null;
  /** The last day of a token that ends, as year-month-day. */
  readonly endsOn: string | undefined;
}

/** GitHub names the end of a token beside each answer, if it has one. */
function endOf(headers: Headers): string | undefined {
  const day = /^\d{4}-\d{2}-\d{2}(?= )/.exec(
    headers.get("github-authentication-token-expiration") ?? "",
  )?.[0];
  if (day === undefined) return undefined;
  try {
    return Temporal.PlainDate.from(day).toString();
  } catch (error) {
    swallow(error, "a day that GitHub's answer does not have right");
    return undefined;
  }
}

async function repositoryFor(
  repository: { readonly owner: string; readonly name: string },
  token: string,
  what: string,
  options: GithubCheckOptions,
): Promise<RepositoryCheck> {
  const { body: raw, headers } = await githubGet(
    `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`,
    token,
    what,
    options,
  );
  const body = recordOf(raw, "repository");
  const owner = recordOf(body.owner, "repository owner");
  if (
    typeof owner.login !== "string" ||
    owner.login.toLowerCase() !== repository.owner.toLowerCase() ||
    typeof body.name !== "string" ||
    body.name.toLowerCase() !== repository.name.toLowerCase()
  )
    throw new HubInstallError(
      `GitHub answered the ${what} with another repository than ${repository.owner}/${repository.name}`,
    );
  const permissions =
    typeof body.permissions === "object" &&
    body.permissions !== null &&
    !Array.isArray(body.permissions)
      ? (body.permissions as Record<string, unknown>)
      : undefined;
  return {
    identity: {
      owner: owner.login,
      ownerId: stringField(owner.id, "an owner ID"),
      name: body.name,
      repositoryId: stringField(body.id, "a repository ID"),
    },
    isPrivate: typeof body.private === "boolean" ? body.private : true,
    canPush: permissions?.push === true,
    oauthScopes: headers.get("x-oauth-scopes"),
    endsOn: endOf(headers),
  };
}

function hasPublishWriteScope(check: RepositoryCheck): boolean {
  if (check.oauthScopes === null) return true;
  const scopes = check.oauthScopes
    .split(",")
    .map((scope) => scope.trim().toLowerCase())
    .filter(Boolean);
  return (
    scopes.includes("repo") ||
    (!check.isPrivate && scopes.includes("public_repo"))
  );
}

async function verifyPublishAccess(
  repository: { readonly owner: string; readonly name: string },
  check: RepositoryCheck,
  token: string,
  options: GithubCheckOptions,
): Promise<void> {
  const slug = `${repository.owner}/${repository.name}`;
  if (!check.canPush)
    throw new HubInstallError(
      `The publishing token does not have push permission on ${slug}`,
    );
  if (!hasPublishWriteScope(check))
    throw new HubInstallError(
      `The publishing token lacks repository write scope for ${slug}`,
    );
  const { body } = await githubGet(
    `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/pulls?state=all&per_page=1`,
    token,
    "publishing token",
    options,
  );
  if (!Array.isArray(body))
    throw new HubInstallError(
      `GitHub answered the publishing token without a pull request list for ${slug}`,
    );
}

/** Check one credential with the requests of its role. This leaves out whose it is. */
export async function checkTokenRole(
  role: TokenRole,
  token: string,
  repository: { readonly owner: string; readonly name: string },
  options: GithubCheckOptions,
): Promise<Pick<RepositoryCheck, "identity" | "endsOn">> {
  const check = await repositoryFor(
    repository,
    token,
    TOKEN_WHAT[role],
    options,
  );
  if (role === "publish")
    await verifyPublishAccess(repository, check, token, options);
  return check;
}

/** Check each given credential against GitHub and return the repository's
 * stable IDs. `known` is the repository that they all have to reach. */
export async function validateGithubTokens(
  repositorySlug: string,
  tokens: Partial<GithubTokens>,
  options: GithubCheckOptions = {},
  known?: GithubRepositoryIdentity,
): Promise<ValidatedGithubTokens> {
  const repository = parseRepositorySlug(repositorySlug);
  const named = distinctGithubTokens(tokens);
  const logins: Partial<Record<TokenRole, string>> = {};
  let identity = known;
  for (const role of TOKEN_ROLES) {
    const token = named[role];
    if (token === undefined) continue;
    logins[role] = await tokenLogin(token, TOKEN_WHAT[role], options);
    const check = await checkTokenRole(role, token, repository, options);
    if (identity === undefined) identity = check.identity;
    else if (
      identity.ownerId !== check.identity.ownerId ||
      identity.repositoryId !== check.identity.repositoryId
    )
      throw new HubInstallError(
        known === undefined
          ? "GitHub answered the three tokens with different repositories"
          : `The ${TOKEN_WHAT[role]} reaches another repository than the one this Hub works on`,
      );
  }
  if (identity === undefined)
    throw new HubInstallError("No GitHub credential was checked");
  return { repository: identity, logins };
}

export interface SecretSource {
  readonly path: string;
  readonly staged: boolean;
}

/** Where one secret of the job comes from. "saved" keeps the one of an earlier
 * run, which the installing person's own process never sees. */
export type JobSecret = SecretSource | "saved";

export interface AgentsJob {
  readonly schema: "jig-hub-install-agents/v1";
  readonly installed: string;
  readonly repository: GithubRepositoryIdentity;
  readonly tokens: {
    readonly hubRead: JobSecret;
    readonly dispatcherRead: JobSecret;
    readonly publish: JobSecret;
  };
  readonly agent: string;
  readonly agentSignIn?: JobSecret;
  readonly stageDir: string;
  readonly installerUid: number;
  readonly installerGid: number;
}

export function defaultStageDirectory(): string {
  const uid = process.getuid?.() ?? 0;
  return join(
    process.env.XDG_RUNTIME_DIR ?? tmpdir(),
    `jig-hub-install-${uid}`,
  );
}

export function ensureStageDirectory(path: string): void {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isDirectory() ||
      existing.isSymbolicLink() ||
      existing.uid !== uid ||
      (existing.mode & 0o777) !== 0o700
    )
      throw new HubInstallError(
        `${path} must be your private staging directory (mode 0700)`,
      );
    return;
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.getuid?.() === 0) chownSync(path, uid, gid);
  chmodSync(path, 0o700);
  const check = lstatSync(path);
  if (
    !check.isDirectory() ||
    check.isSymbolicLink() ||
    check.uid !== uid ||
    (check.mode & 0o777) !== 0o700
  )
    throw new HubInstallError(
      `${path} must be your private staging directory (mode 0700)`,
    );
}

export function writeStageFile(
  directory: string,
  text: string,
  options: { readonly mode: number; readonly owner?: number },
): string {
  const name = `${STAGING_PREFIX}${randomBytes(6).toString("hex")}`;
  const path = join(directory, name);
  const fd = openSync(path, "wx", options.mode);
  try {
    writeFileSync(fd, text);
    if (options.owner !== undefined)
      fchownSync(fd, options.owner, options.owner);
    fchmodSync(fd, options.mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return path;
}

export function writePrivateStageFile(
  path: string,
  text: string,
  owner = process.getuid?.() ?? 0,
  gid = process.getgid?.() ?? 0,
): void {
  const dir = dirname(path);
  const temp = join(dir, `${STAGING_PREFIX}${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, text);
    if (owner !== process.getuid?.() || gid !== process.getgid?.())
      fchownSync(fd, owner, gid);
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export const checkGithubTokens = validateGithubTokens;
export const parseRepository = parseRepositorySlug;
export const readTokenFile = readGithubTokenFile;
export const distinctTokens = distinctGithubTokens;
export const checkTokens = distinctGithubTokens;
