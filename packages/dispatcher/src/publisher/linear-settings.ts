// Scope: per-organization Linear settings inside publisher.json. One private
// 0600 token file belongs to one organization, and each configured team maps to
// one configured GitHub repository or to several by label, with optional claim and settlement rules.
import { sourceKindOf } from "@jig/protocol/source-kind";
import { isAbsolute, resolve } from "node:path";
import { fail, record } from "./owner-files.ts";
import {
  exactKeys,
  namedRepositories,
  SETTING_NAME,
} from "./settings-repositories.ts";

const LINEAR_API = "https://api.linear.app/graphql";

export interface LinearClaimConfig {
  readonly state?: string;
  readonly assignee?: string;
}

export interface LinearTeamSettings {
  /** The configured GitHub repositories (`owner/name`) that draft PRs go to:
   * one, or those the Hub chooses among by the issue's labels. */
  readonly repositories: readonly string[];
  /** Optional idempotent claim action(s) before launching the agent. */
  readonly claim?: LinearClaimConfig;
  /** Target workflow state name or ID after merge (defaults to sole completed state). */
  readonly settleState?: string;
}

export interface LinearOrgSettings {
  /** Private 0600 file holding this organization's scoped Linear write token. */
  readonly tokenFile: string;
  /** GraphQL endpoint (HTTPS, or loopback HTTP in tests). */
  readonly endpoint: string;
  readonly teams: Readonly<Record<string, LinearTeamSettings>>;
}

export type LinearSettings = Readonly<Record<string, LinearOrgSettings>>;

const CONTRACT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ASSIGNEE_ID = /^[^\p{Cc}]{1,128}$/u;

function endpointOf(value: unknown): string {
  if (value === undefined) return LINEAR_API;
  if (typeof value !== "string") return fail("linear.endpoint");
  const url = URL.parse(value);
  if (!url?.pathname || url.search || url.hash || url.username || url.password)
    fail("linear.endpoint");
  if (url.href === LINEAR_API) return LINEAR_API;
  const local =
    url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local) return fail("linear.endpoint");
  return url.href;
}

function claimOf(value: unknown): LinearClaimConfig | undefined {
  if (value === undefined) return undefined;
  const raw = record(value, "linear.claim");
  exactKeys(raw, ["state", "assignee"], "linear.claim");
  const { state, assignee } = raw;
  if (
    state !== undefined &&
    (typeof state !== "string" || !SETTING_NAME.test(state.trim()))
  )
    fail("linear.claim.state");
  if (
    assignee !== undefined &&
    (typeof assignee !== "string" || !ASSIGNEE_ID.test(assignee.trim()))
  )
    fail("linear.claim.assignee");
  if (state === undefined && assignee === undefined) fail("linear.claim");
  return {
    ...(state !== undefined ? { state: (state as string).trim() } : {}),
    ...(assignee !== undefined
      ? { assignee: (assignee as string).trim() }
      : {}),
  };
}

function teamOf(
  value: unknown,
  repositories: readonly string[],
): LinearTeamSettings {
  const raw = record(value, "linear.teams");
  exactKeys(raw, ["repository", "claim", "settleState"], "linear.teams");
  const { repository, claim, settleState } = raw;
  const targets = namedRepositories(
    repository,
    repositories,
    "linear.teams.repository",
  );
  if (
    settleState !== undefined &&
    (typeof settleState !== "string" || !SETTING_NAME.test(settleState.trim()))
  )
    fail("linear.teams.settleState");
  const parsedClaim = claimOf(claim);
  return {
    repositories: targets,
    ...(parsedClaim ? { claim: parsedClaim } : {}),
    ...(settleState !== undefined
      ? { settleState: (settleState as string).trim() }
      : {}),
  };
}

function parseOrg(
  orgId: string,
  rawOrg: unknown,
  repositories: readonly string[],
  tokenFiles: Set<string>,
): LinearOrgSettings {
  if (!CONTRACT_ID.test(orgId) || sourceKindOf(orgId) !== "linear")
    fail("linear.organizationId");
  const org = record(rawOrg, "linear");
  exactKeys(org, ["tokenFile", "endpoint", "teams"], "linear");
  const { tokenFile, endpoint, teams: rawTeams } = org;
  if (typeof tokenFile !== "string" || !isAbsolute(tokenFile))
    fail("linear.tokenFile");
  const normalizedTokenFile = resolve(tokenFile);
  if (tokenFiles.has(normalizedTokenFile)) fail("linear.tokenFile");
  tokenFiles.add(normalizedTokenFile);
  const teamEntries = Object.entries(record(rawTeams, "linear.teams"));
  if (teamEntries.length === 0) fail("linear.teams");
  const teams: Record<string, LinearTeamSettings> = {};
  for (const [teamId, rawTeam] of teamEntries) {
    if (!CONTRACT_ID.test(teamId)) fail("linear.teamId");
    teams[teamId] = teamOf(rawTeam, repositories);
  }
  return {
    tokenFile: normalizedTokenFile,
    endpoint: endpointOf(endpoint),
    teams,
  };
}

export function linearSettings(
  value: unknown,
  repositories: readonly string[],
): LinearSettings | undefined {
  if (value === undefined) return undefined;
  const entries = Object.entries(record(value, "linear"));
  if (entries.length === 0) fail("linear");
  const tokenFiles = new Set<string>();
  const result: Record<string, LinearOrgSettings> = {};
  for (const [orgId, rawOrg] of entries)
    result[orgId] = parseOrg(orgId, rawOrg, repositories, tokenFiles);
  return result;
}
