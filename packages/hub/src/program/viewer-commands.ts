// Scope: the administrator's commands about viewers, as the administration
// socket runs them: list, allow, issue a token, and revoke a viewer or a token.
import type { ViewerCapability } from "@jig/protocol/contract";
import {
  type ForgeLogins,
  isWorkIdentities,
  repositoryOwner,
} from "../core/viewer/ports.ts";
import type { Administration } from "../identity/index.ts";
import {
  type Input,
  InvalidCommand,
  integer,
  text,
} from "./administration-input.ts";

const CAPABILITIES: readonly string[] = [
  "work.read",
  "health.read",
  "fleet.read",
  "work.operate",
  "fleet.admin",
  "work.merge",
  "hub.export",
  "teams.configure",
] satisfies ViewerCapability[];
const TOKEN_CLASSES = ["human-cli", "human-mcp", "service-read"] as const;
const REPOSITORY = /^(?=.{3,200}$)[a-z0-9._-]+\/[a-z0-9._-]+$/;
const MAX_REPOSITORIES = 500;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MAX_DAYS = 365;
const MAX_HOURS = 24;

const isCapability = (value: unknown): value is ViewerCapability =>
  typeof value === "string" && CAPABILITIES.includes(value);

const isRepository = (value: unknown): value is string =>
  typeof value === "string" && REPOSITORY.test(value);

/** A person's login for each owner of the scope's repositories. */
function loginsByOwner(
  value: unknown,
  owners: ReadonlySet<string>,
): Readonly<Record<string, string>> {
  const refuse = (problem = "") => {
    throw new InvalidCommand(`invalid scope forgeLogins${problem}`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return refuse();
  const logins: Record<string, string> = {};
  for (const [owner, login] of Object.entries(value)) {
    if (!owners.has(owner)) return refuse(`: no repository of ${owner}`);
    if (typeof login !== "string") return refuse(`: no login for ${owner}`);
    logins[owner] = login;
  }
  return logins;
}

/** The scope's GitHub login, or its logins by owner. To merge, a person needs
 * one for every owner. */
function scopeLogins(
  { forgeLogin, forgeLogins }: Record<string, unknown>,
  repositories: readonly string[],
  merges: boolean,
): ForgeLogins {
  if (forgeLogin !== undefined && typeof forgeLogin !== "string")
    throw new InvalidCommand("invalid scope forgeLogin");
  if (forgeLogin !== undefined && forgeLogins !== undefined)
    throw new InvalidCommand(
      "invalid scope forgeLogins: name forgeLogin or forgeLogins",
    );
  if (forgeLogin !== undefined) return { forgeLogin };
  const owners = new Set(repositories.map(repositoryOwner));
  const logins = loginsByOwner(forgeLogins ?? {}, owners);
  const missing = [...owners].find((owner) => !Object.hasOwn(logins, owner));
  if (merges && missing !== undefined)
    throw new InvalidCommand(
      `invalid scope forgeLogins: no login for ${missing}`,
    );
  return forgeLogins === undefined ? {} : { forgeLogins: logins };
}

/** A viewer's scope file: exactly its capabilities, repositories and fleet. */
function viewerScope(value: unknown) {
  const scope = typeof value === "object" && value !== null ? value : {};
  const {
    capabilities,
    repositories,
    forgeLogin,
    forgeLogins,
    workIdentities,
    fleetScope = "none",
    ...unknown
  } = scope as Record<string, unknown>;
  if (
    Object.keys(unknown).length ||
    !Array.isArray(capabilities) ||
    !capabilities.length ||
    !capabilities.every(isCapability)
  )
    throw new InvalidCommand("invalid scope capabilities");
  if (
    !Array.isArray(repositories) ||
    repositories.length > MAX_REPOSITORIES ||
    !repositories.every(isRepository)
  )
    throw new InvalidCommand("invalid scope repositories");
  if (fleetScope !== "none" && fleetScope !== "all")
    throw new InvalidCommand("invalid scope fleetScope");
  if (workIdentities !== undefined && !isWorkIdentities(workIdentities))
    throw new InvalidCommand("invalid scope workIdentities");
  return {
    ...(workIdentities === undefined ? {} : { workIdentities }),
    ...scopeLogins(
      { forgeLogin, forgeLogins },
      repositories,
      capabilities.includes("work.merge"),
    ),
    capabilities: [...new Set(capabilities)].sort(),
    repositories: [...new Set(repositories)].sort(),
    fleetScope,
  } as const;
}

/** A person of the company's provider may be allowed without terms of their
 * own, which lifts a revocation and leaves what their groups give. */
const allowedScope = (input: Input) =>
  input.scope === undefined && /^oidc(?:-subject)?:/.test(text(input, "viewer"))
    ? ({ capabilities: [], repositories: [], fleetScope: "none" } as const)
    : viewerScope(input.scope);

function tokenClass(input: Input) {
  const found = TOKEN_CLASSES.find((name) => name === input.tokenClass);
  if (!found) throw new InvalidCommand("invalid tokenClass");
  return found;
}

/** The words of a repeatable option, or undefined when it was not given. */
function named<T extends string>(
  input: Input,
  field: string,
  known: (value: unknown) => value is T,
): readonly T[] | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every(known))
    throw new InvalidCommand(`invalid ${field}`);
  return value;
}

export const viewerCommands: Readonly<
  Record<string, (operations: Administration, input: Input) => unknown>
> = {
  viewers: (operations) => operations.viewers(),
  exports: (operations) => operations.exports(),
  "sign-in": (operations) => operations.signIn(),
  allow: (operations, input) =>
    operations.allowViewer({
      ...allowedScope(input),
      viewer: text(input, "viewer"),
      lifetimeMs: integer(input, "days", MAX_DAYS) * DAY,
      actor: text(input, "actor"),
    }),
  token: (operations, input) =>
    operations.issueToken({
      viewer: text(input, "viewer"),
      tokenClass: tokenClass(input),
      label: text(input, "label").slice(0, 128),
      lifetimeMs: integer(input, "hours", MAX_HOURS) * HOUR,
      capabilities: named(input, "capabilities", isCapability),
      repositories: named(input, "repositories", isRepository),
    }),
  "revoke-viewer": (operations, input) =>
    operations.revokeViewer({
      viewer: text(input, "target"),
      actor: text(input, "actor"),
    }),
  "revoke-token": (operations, input) =>
    operations.revokeToken({ tokenId: text(input, "target") }),
};
