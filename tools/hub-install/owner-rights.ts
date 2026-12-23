// Scope: whether the publisher's credentials can do the owner's chores that
// each repository opts into, checked before the host becomes eligible.
import { lstatSync, readFileSync } from "node:fs";
import { swallow } from "../../plugin/shared/errors.ts";
import type { OwnerChoreRepository } from "../../packages/dispatcher/src/host/owner-chores.ts";
import {
  parseSettings,
  type PublisherSettings,
  SettingsProblem,
  tokenFileOf,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import type { HostScope } from "../../packages/protocol/src/contract/entry.ts";
import type { OwnerChoresOptIn } from "../../packages/protocol/src/owner-chores.ts";
import {
  parseToken,
  parseTokenPermissions,
  permissionsFile,
  type StoredToken,
  tokenDigestOf,
} from "../../packages/protocol/src/token-file.ts";
import { HubInstallError } from "./staging.ts";

const GITHUB_API = "https://api.github.com";
type Rights = Readonly<Record<string, "read" | "write">>;

/** The publisher token's rights that each chore needs, and no other chore's.
 * A board in Linear or Jira is written with that tracker's credential. */
export function requiredPublisherRights(optIn: OwnerChoresOptIn): Rights {
  return {
    ...(optIn.labels || optIn.notices
      ? { issues: "write", pull_requests: "write" }
      : {}),
    ...(optIn.notices ? { contents: "write" } : {}),
    ...(optIn.board === "github-labels" ? { issues: "write" } : {}),
    ...(optIn.board === "github-project" ? { projects: "write" } : {}),
  };
}

const LEVEL = { read: 1, write: 2, admin: 3 } as const;

/** The permissions this token's rights lack for `required`, by name. */
function missingTokenRights(
  granted: Readonly<Record<string, string>>,
  required: Rights,
): string[] {
  const missing: string[] = [];
  for (const [name, need] of Object.entries(required)) {
    const have = granted[name];
    const rank =
      have === undefined ? 0 : (LEVEL[have as keyof typeof LEVEL] ?? 0);
    if (rank < LEVEL[need]) missing.push(`${name}: ${need}`);
  }
  return missing;
}

function readPrivateFile(path: string, what: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined)
    throw new HubInstallError(`${what} ${path} is missing`);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new HubInstallError(`${what} ${path} must be a regular file`);
  if ((stat.mode & 0o077) !== 0)
    throw new HubInstallError(
      `${what} ${path} must be readable by its owner only (mode 0600)`,
    );
  return readFileSync(path, "utf8");
}

function storedTokenOf(path: string): StoredToken {
  const stored = parseToken(readPrivateFile(path, "The token file"));
  if (!stored)
    throw new HubInstallError(`The token file ${path} does not hold one token`);
  return stored;
}

async function classicScopes(
  token: string,
  api: string,
): Promise<readonly string[] | undefined> {
  let response: Response;
  try {
    response = await fetch(`${api}/rate_limit`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "jig-hub-install",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    swallow(error, "a classic token's scopes could not be read");
    return undefined;
  }
  const header = response.headers.get("x-oauth-scopes");
  await response.body?.cancel().catch(() => undefined);
  if (header === null) return undefined;
  return header
    .split(",")
    .map((scope) => scope.trim().toLowerCase())
    .filter((scope) => scope !== "");
}

function permissionsFromScopes(scopes: readonly string[]): Rights {
  const permissions: Record<string, "read" | "write"> = {};
  if (scopes.includes("repo") || scopes.includes("public_repo")) {
    permissions.issues = "write";
    permissions.pull_requests = "write";
    permissions.contents = "write";
  }
  if (scopes.includes("project")) permissions.projects = "write";
  return permissions;
}

const hasEnded = ({ endsAt }: StoredToken, nowMs: number) =>
  endsAt !== undefined && endsAt.epochMilliseconds <= nowMs;

function sidecarRights(
  tokenFile: string,
  stored: StoredToken,
  nowMs: number,
): Readonly<Record<string, string>> | undefined {
  const metaPath = permissionsFile(tokenFile);
  const stat = lstatSync(metaPath, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  const meta = parseTokenPermissions(
    readPrivateFile(metaPath, "The publisher token permissions file"),
  );
  if (!meta) return undefined;
  if (meta.tokenDigest !== tokenDigestOf(stored.token)) return undefined;
  if (meta.endsAt.epochMilliseconds <= nowMs) return undefined;
  if (stored.endsAt !== undefined && !meta.endsAt.equals(stored.endsAt))
    return undefined;
  return meta.permissions;
}

/** The token goes to GitHub, or to the one other server that the operator
 * names, whatever the settings file says. */
function checkForge(api: string, forgeApi: string | undefined): void {
  if (api !== GITHUB_API && api !== forgeApi)
    throw new HubInstallError(
      `The publisher settings name the forge ${api}. The token is sent there only with --forge-api ${api}`,
    );
}

async function tokenRightsOf(
  tokenFile: string,
  api: string,
  options: PreflightOptions,
): Promise<Readonly<Record<string, string>> | undefined> {
  const { nowMs, readOAuthScopes = classicScopes } = options;
  const stored = storedTokenOf(tokenFile);
  if (hasEnded(stored, nowMs)) return undefined;
  const fromSidecar = sidecarRights(tokenFile, stored, nowMs);
  if (fromSidecar !== undefined) return fromSidecar;
  checkForge(api, options.forgeApi);
  const scopes = await readOAuthScopes(stored.token, api);
  return scopes === undefined ? undefined : permissionsFromScopes(scopes);
}

export interface PreflightOptions {
  readonly publisherFile: string;
  readonly repositories: readonly OwnerChoreRepository[];
  readonly scope: HostScope;
  readonly nowMs: number;
  /** The API of a forge other than GitHub that may receive the token. */
  readonly forgeApi?: string | undefined;
  readonly readOAuthScopes?:
    | ((
        token: string,
        api: string,
      ) =>
        | Promise<readonly string[] | undefined>
        | readonly string[]
        | undefined)
    | undefined;
}

/** `read`, whose problem with the settings is told as the installer's own. */
function fromSettings<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SettingsProblem)
      throw new HubInstallError(`${what}: ${error.message}`);
    throw error;
  }
}

/** Board updates in another tracker need the credential that the publisher
 * holds for it. */
function checkBoardCredential(
  settings: PublisherSettings,
  { repo, optIn }: OwnerChoreRepository,
  nowMs: number,
): void {
  if (optIn.board === "jira")
    throw new HubInstallError(
      `${repo} keeps its board in Jira, and the publisher holds no Jira credential`,
    );
  if (optIn.board !== "linear") return;
  const org = Object.values(settings.linear ?? {}).find(({ teams }) =>
    Object.values(teams).some(({ repository }) => repository === repo),
  );
  if (!org)
    throw new HubInstallError(
      `${repo} keeps its board in Linear, and "linear" in the publisher settings names no team for it`,
    );
  if (hasEnded(storedTokenOf(org.tokenFile), nowMs))
    throw new HubInstallError(`The Linear token for ${repo} has ended`);
}

const listed = (rights: Rights) =>
  Object.entries(rights)
    .map(([name, level]) => `${name}: ${level}`)
    .join(", ");

async function checkForgeRights(
  settings: PublisherSettings,
  { repo, optIn, chores }: OwnerChoreRepository,
  options: PreflightOptions,
): Promise<void> {
  const required = requiredPublisherRights(optIn);
  if (Object.keys(required).length === 0) return;
  const tokenFile = fromSettings(
    `The publisher settings have no token for ${repo}`,
    () => tokenFileOf(settings, repo),
  );
  const granted = await tokenRightsOf(tokenFile, settings.forge.api, options);
  if (granted === undefined)
    throw new HubInstallError(
      `The publisher token for ${repo} has no readable rights; grant ${listed(required)} and keep its permissions record beside the token`,
    );
  const missing = missingTokenRights(granted, required);
  if (missing.length > 0)
    throw new HubInstallError(
      `The publisher token for ${repo} lacks the rights for ${chores.join(", ")}: ${missing.join(", ")}`,
    );
}

/** Check that the publisher's credentials can do each repository's chores.
 * Returns the repositories that were checked. */
export async function preflightPublisherTokens(
  options: PreflightOptions,
): Promise<readonly string[]> {
  const { repositories, publisherFile, scope, nowMs } = options;
  if (repositories.length === 0) return [];
  const settings = fromSettings("The publisher settings cannot be used", () =>
    parseSettings(
      readPrivateFile(publisherFile, "The publisher settings file"),
    ),
  );
  for (const each of repositories) {
    if (!scope.repositories.includes(each.repo))
      throw new HubInstallError(
        `${each.repo} opts into ${each.chores.join(", ")}, but it is not in this host's scope`,
      );
    checkBoardCredential(settings, each, nowMs);
    await checkForgeRights(settings, each, options);
  }
  return repositories.map(({ repo }) => repo);
}
