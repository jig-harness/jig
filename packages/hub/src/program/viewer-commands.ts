// Scope: the administrator's commands about viewers, as the administration
// socket runs them: list, allow, issue a token, and revoke a viewer or a token.
import type { ViewerCapability } from "@jig/protocol/contract";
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

/** A viewer's scope file: exactly its capabilities, repositories and fleet. */
function viewerScope(value: unknown) {
  const scope = typeof value === "object" && value !== null ? value : {};
  const {
    capabilities,
    repositories,
    forgeLogin,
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
  if (forgeLogin !== undefined && typeof forgeLogin !== "string")
    throw new InvalidCommand("invalid scope forgeLogin");
  return {
    ...(forgeLogin === undefined ? {} : { forgeLogin }),
    capabilities: [...new Set(capabilities)].sort(),
    repositories: [...new Set(repositories)].sort(),
    fleetScope,
  } as const;
}

function tokenClass(input: Input) {
  const found = TOKEN_CLASSES.find((name) => name === input.tokenClass);
  if (!found) throw new InvalidCommand("invalid tokenClass");
  return found;
}

export const viewerCommands: Readonly<
  Record<string, (operations: Administration, input: Input) => unknown>
> = {
  viewers: (operations) => operations.viewers(),
  allow: (operations, input) =>
    operations.allowViewer({
      ...viewerScope(input.scope),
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
    }),
  "revoke-viewer": (operations, input) =>
    operations.revokeViewer({
      viewer: text(input, "target"),
      actor: text(input, "actor"),
    }),
  "revoke-token": (operations, input) =>
    operations.revokeToken({ tokenId: text(input, "target") }),
};
