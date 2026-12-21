// Scope: pre-write verification and read-only eligibility classification for
// Linear team bindings. Checks organization, team (by key or UUID), repository
// mapping, optional publisher.json claim/settle settings (never reading the
// write key), and classifies workspace issues into offered vs not-offered.
import { readFileSync } from "node:fs";
import type { GithubRepository } from "../intake/github-reader.ts";
import { object } from "../server/wire.ts";
import {
  BindSourceError,
  type LinearCheckClient,
  type LinearCheckIssue,
  type LinearOrgInfo,
  type LinearStateInfo,
  type LinearTeamInfo,
  type LinearUserInfo,
  type LinearWorkspaceInfo,
} from "./bind-source-client.ts";
import { HOLD_LABEL } from "./issue-offers.ts";
import type { SourcesConfig } from "./sources-config.ts";

const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);
const STATE_NAME = /^[^\p{Cc}]{1,64}$/u;
const ASSIGNEE_ID = /^[^\p{Cc}]{1,128}$/u;

interface PublisherTeamChecks {
  readonly repository: string;
  readonly claimState?: string;
  readonly claimAssignee?: string;
  readonly settleState?: string;
  readonly repositories: readonly string[];
}

export interface StateOverrides {
  readonly claimState?: string | undefined;
  readonly settleState?: string | undefined;
  readonly claimAssignee?: string | undefined;
}

export type ResolvedClaimAssignee =
  | { readonly mode: "viewer" }
  | {
      readonly mode: "user";
      readonly id: string;
      readonly displayName: string;
      readonly configured: string;
    };

export interface VerifiedLinearSetup {
  readonly organization: LinearOrgInfo;
  readonly team: LinearTeamInfo;
  readonly repository: GithubRepository;
  readonly pickupLabel: string | undefined;
  readonly publisherChecked: boolean;
  readonly claimState: LinearStateInfo | undefined;
  readonly settleState: LinearStateInfo | undefined;
  readonly claimAssignee: ResolvedClaimAssignee | undefined;
}

export type ExclusionKind = "label" | "state" | "assignee" | "team" | "blocked";

export interface IssueExclusionReason {
  readonly kind: ExclusionKind;
  readonly detail: string;
}

export interface OfferedIssueSummary {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly teamKey: string;
  readonly teamId: string;
  readonly state: string;
  readonly assignee: string | null;
}

export interface SkippedIssueSummary extends OfferedIssueSummary {
  readonly reasons: readonly IssueExclusionReason[];
}

const repoFullName = (repo: GithubRepository): string =>
  `${repo.owner}/${repo.name}`;

/** Resolve a Linear team by exact UUID, exact key, or unique case-insensitive key. */
export function resolveLinearTeam(
  teams: readonly LinearTeamInfo[],
  query: string,
): LinearTeamInfo {
  const trimmed = query.trim();
  if (!trimmed)
    throw new BindSourceError(
      "sources.linear.teamIds",
      "Specify a Linear team key or UUID.",
      2,
    );
  const byId = teams.find((t) => t.id === trimmed);
  if (byId) return byId;
  const byExactKey = teams.filter((t) => t.key === trimmed);
  if (byExactKey.length === 1 && byExactKey[0]) return byExactKey[0];
  const lower = trimmed.toLowerCase();
  const byFoldKey = teams.filter((t) => t.key.toLowerCase() === lower);
  if (byFoldKey.length === 1 && byFoldKey[0]) return byFoldKey[0];
  if (byFoldKey.length > 1)
    throw new BindSourceError(
      "sources.linear.teamIds",
      `Team key "${trimmed}" matches multiple Linear teams; pass the team UUID instead.`,
    );
  throw new BindSourceError(
    "sources.linear.teamIds",
    `Linear team "${trimmed}" was not found in the workspace; check sources.linear.teamIds and sources.linear.tokenFile team scope.`,
  );
}

function assertAllowedKeys(
  rec: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
): void {
  const unknown = Object.keys(rec).find((key) => !allowed.includes(key));
  if (unknown !== undefined)
    throw new BindSourceError(
      `${prefix}.${unknown}`,
      `Unknown setting ${prefix}.${unknown}.`,
    );
}

function parsePublisherClaim(
  rawClaim: unknown,
  prefix: string,
): { readonly claimState?: string; readonly claimAssignee?: string } {
  if (rawClaim === undefined) return {};
  const claim = object(rawClaim);
  if (!claim)
    throw new BindSourceError(
      `${prefix}.claim`,
      `${prefix}.claim must be a JSON object.`,
    );
  assertAllowedKeys(claim, ["state", "assignee"], `${prefix}.claim`);
  const { state, assignee } = claim;
  if (
    state !== undefined &&
    (typeof state !== "string" || !STATE_NAME.test(state.trim()))
  )
    throw new BindSourceError(
      `${prefix}.claim.state`,
      `${prefix}.claim.state must be a non-empty workflow state name or ID.`,
    );
  if (
    assignee !== undefined &&
    (typeof assignee !== "string" || !ASSIGNEE_ID.test(assignee.trim()))
  )
    throw new BindSourceError(
      `${prefix}.claim.assignee`,
      `${prefix}.claim.assignee must be "viewer" or a non-empty user ID.`,
    );
  if (state === undefined && assignee === undefined)
    throw new BindSourceError(
      `${prefix}.claim`,
      `${prefix}.claim must set at least one of state or assignee.`,
    );
  return {
    ...(state !== undefined ? { claimState: (state as string).trim() } : {}),
    ...(assignee !== undefined
      ? { claimAssignee: (assignee as string).trim() }
      : {}),
  };
}

/** Read only the non-secret Linear team settings from publisher.json (never touches tokenFile). */
function readPublisherLinearTeam(
  file: string,
  organizationId: string,
  teamId: string,
): PublisherTeamChecks {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new BindSourceError(
      "--publisher",
      `Could not read or parse publisher configuration at --publisher ("${file}").`,
    );
  }
  const root = object(raw);
  if (!root)
    throw new BindSourceError(
      "--publisher",
      "publisher.json must be a JSON object.",
    );
  const repositories = Array.isArray(root.repositories)
    ? root.repositories.filter((r): r is string => typeof r === "string")
    : [];
  const linear = object(root.linear);
  const org = object(linear?.[organizationId]);
  if (!org)
    throw new BindSourceError(
      `publisher.json: linear.${organizationId}`,
      `publisher.json is missing linear.${organizationId}.`,
    );
  const teams = object(org.teams);
  const prefix = `publisher.json: linear.${organizationId}.teams.${teamId}`;
  const team = object(teams?.[teamId]);
  if (!team)
    throw new BindSourceError(
      prefix,
      `publisher.json is missing linear.${organizationId}.teams.${teamId}.`,
    );
  assertAllowedKeys(team, ["repository", "claim", "settleState"], prefix);
  if (typeof team.repository !== "string" || !team.repository.trim())
    throw new BindSourceError(
      `${prefix}.repository`,
      `Set linear.${organizationId}.teams.${teamId}.repository in publisher.json.`,
    );
  const { settleState: rawSettle } = team;
  if (
    rawSettle !== undefined &&
    (typeof rawSettle !== "string" || !STATE_NAME.test(rawSettle.trim()))
  )
    throw new BindSourceError(
      `${prefix}.settleState`,
      `${prefix}.settleState must be a non-empty workflow state name or ID.`,
    );
  const claim = parsePublisherClaim(team.claim, prefix);
  return {
    repository: team.repository.trim(),
    ...claim,
    ...(rawSettle !== undefined
      ? { settleState: (rawSettle as string).trim() }
      : {}),
    repositories,
  };
}

function findUniqueState(
  states: readonly LinearStateInfo[],
  configured: string,
  setting: string,
): LinearStateInfo {
  const matches = states.filter(
    (s) => s.id === configured || s.name === configured,
  );
  if (matches.length === 1 && matches[0]) return matches[0];
  const names = states.map((s) => `${s.name} (${s.type})`).join(", ");
  throw new BindSourceError(
    setting,
    `Workflow state "${configured}" in ${setting} did not match a unique state on the team (available: ${names || "none"}).`,
  );
}

function resolveConfiguredStates(options: {
  readonly states: readonly LinearStateInfo[];
  readonly organizationId: string;
  readonly teamId: string;
  readonly publisher: PublisherTeamChecks | undefined;
  readonly overrides: StateOverrides;
}): {
  readonly claimState: LinearStateInfo | undefined;
  readonly settleState: LinearStateInfo | undefined;
} {
  const { states, organizationId, teamId, publisher, overrides } = options;
  const teamPrefix = `publisher.json: linear.${organizationId}.teams.${teamId}`;
  const rawClaim = overrides.claimState ?? publisher?.claimState;
  const claimSetting =
    overrides.claimState !== undefined
      ? "--claim-state"
      : `${teamPrefix}.claim.state`;
  let claimState: LinearStateInfo | undefined;
  if (rawClaim !== undefined) {
    claimState = findUniqueState(states, rawClaim, claimSetting);
    if (CLOSED_TYPES.has(claimState.type)) {
      const openNames = states
        .filter((s) => !CLOSED_TYPES.has(s.type))
        .map((s) => s.name)
        .join(", ");
      throw new BindSourceError(
        claimSetting,
        `Workflow state "${claimState.name}" in ${claimSetting} is closed (${claimState.type}); choose an open state (${openNames || "none"}).`,
      );
    }
  }

  const rawSettle = overrides.settleState ?? publisher?.settleState;
  const settleSetting =
    overrides.settleState !== undefined
      ? "--settle-state"
      : `${teamPrefix}.settleState`;
  let settleState: LinearStateInfo | undefined;
  if (rawSettle !== undefined) {
    settleState = findUniqueState(states, rawSettle, settleSetting);
  } else if (publisher !== undefined) {
    const completed = states.filter((s) => s.type === "completed");
    if (completed.length !== 1 || !completed[0]) {
      const names = completed.map((s) => s.name).join(", ");
      throw new BindSourceError(
        `${teamPrefix}.settleState`,
        `Team has ${completed.length} completed workflow state(s) (${names || "none"}); set ${teamPrefix}.settleState explicitly.`,
      );
    }
    settleState = completed[0];
  }
  return { claimState, settleState };
}

async function resolveConfiguredAssignee(options: {
  readonly organizationId: string;
  readonly teamId: string;
  readonly publisher: PublisherTeamChecks | undefined;
  readonly overrides: StateOverrides;
  readonly client: LinearCheckClient;
}): Promise<ResolvedClaimAssignee | undefined> {
  const { organizationId, teamId, publisher, overrides, client } = options;
  const configured = overrides.claimAssignee ?? publisher?.claimAssignee;
  if (configured === undefined) return undefined;
  if (configured === "viewer") return { mode: "viewer" };
  const setting =
    overrides.claimAssignee !== undefined
      ? "--claim-assignee"
      : `publisher.json: linear.${organizationId}.teams.${teamId}.claim.assignee`;
  const user: LinearUserInfo | null = await client.readUser(configured);
  if (!user)
    throw new BindSourceError(
      setting,
      `Linear user "${configured}" in ${setting} was not found in the workspace.`,
    );
  return {
    mode: "user",
    id: user.id,
    displayName: user.displayName,
    configured,
  };
}

export async function validateLinearTeamSetup(options: {
  readonly sources: SourcesConfig;
  readonly workspace: LinearWorkspaceInfo;
  readonly team: LinearTeamInfo;
  readonly repositoryArg: string | undefined;
  readonly publisherFile: string | undefined;
  readonly overrides: StateOverrides;
  readonly client: LinearCheckClient;
}): Promise<VerifiedLinearSetup> {
  const {
    sources,
    workspace,
    team,
    repositoryArg,
    publisherFile,
    overrides,
    client,
  } = options;
  const linear = sources.linear;
  if (!linear)
    throw new BindSourceError(
      "sources.linear",
      "Configure sources.linear in sources.json / hub.json first.",
    );
  if (
    !sources.registries.some(({ location }) =>
      location.trackerInstanceIds.includes(linear.organizationId),
    )
  )
    throw new BindSourceError(
      "sources.registries[].trackerInstanceIds",
      `Add organization "${linear.organizationId}" to sources.registries[].trackerInstanceIds.`,
    );
  if (!linear.teamIds.includes(team.id))
    throw new BindSourceError(
      "sources.linear.teamIds",
      `Add team UUID "${team.id}" (${team.key}) to sources.linear.teamIds.`,
    );

  const repos = sources.github?.repositories ?? [];
  const mappedRepoId = linear.teamRepositories?.[team.id];
  const repository =
    repositoryArg !== undefined
      ? repos.find(
          (r) =>
            repoFullName(r).toLowerCase() ===
            repositoryArg.trim().toLowerCase(),
        )
      : repos.find((r) => r.repositoryId === mappedRepoId);
  if (!repository)
    throw new BindSourceError(
      "sources.github.repositories",
      repositoryArg
        ? `Repository "${repositoryArg}" is not configured in sources.github.repositories.`
        : `Map team "${team.id}" (${team.key}) to a configured repository ID in sources.linear.teamRepositories.`,
    );
  if (mappedRepoId !== repository.repositoryId)
    throw new BindSourceError(
      "sources.linear.teamRepositories",
      `Set sources.linear.teamRepositories["${team.id}"] to "${repository.repositoryId}" (${repoFullName(repository)}).`,
    );

  const publisher =
    publisherFile === undefined
      ? undefined
      : readPublisherLinearTeam(publisherFile, linear.organizationId, team.id);
  if (publisher !== undefined) {
    const expectedRepo = repoFullName(repository);
    if (publisher.repository !== expectedRepo)
      throw new BindSourceError(
        `publisher.json: linear.${linear.organizationId}.teams.${team.id}.repository`,
        `publisher.json maps team ${team.key} (${team.id}) to "${publisher.repository}", not "${expectedRepo}".`,
      );
    if (!publisher.repositories.includes(expectedRepo))
      throw new BindSourceError(
        "publisher.json: repositories",
        `Add "${expectedRepo}" to repositories in publisher.json.`,
      );
  }

  const states = await client.readTeamStates(team.id);
  const { claimState, settleState } = resolveConfiguredStates({
    states,
    organizationId: linear.organizationId,
    teamId: team.id,
    publisher,
    overrides,
  });
  const claimAssignee = await resolveConfiguredAssignee({
    organizationId: linear.organizationId,
    teamId: team.id,
    publisher,
    overrides,
    client,
  });

  return {
    organization: workspace.organization,
    team,
    repository,
    pickupLabel: linear.pickupLabel,
    publisherChecked: publisher !== undefined,
    claimState,
    settleState,
    claimAssignee,
  };
}

function teamReasons(
  issue: LinearCheckIssue,
  checkedTeamIds: ReadonlySet<string>,
  teamRepositories: Readonly<Record<string, string>> | undefined,
): IssueExclusionReason[] {
  if (!checkedTeamIds.has(issue.team.id))
    return [
      {
        kind: "team",
        detail: `team ${issue.team.key} (${issue.team.id}) is outside the checked team(s)`,
      },
    ];
  if (!teamRepositories?.[issue.team.id])
    return [
      {
        kind: "team",
        detail: `team ${issue.team.key} (${issue.team.id}) has no mapping in sources.linear.teamRepositories`,
      },
    ];
  return [];
}

function labelReasons(
  issue: LinearCheckIssue,
  pickupLabel: string | undefined,
): IssueExclusionReason[] {
  const reasons: IssueExclusionReason[] = [];
  if (pickupLabel === undefined) {
    reasons.push({
      kind: "label",
      detail: "sources.linear.pickupLabel is not configured",
    });
  } else if (!issue.labels.includes(pickupLabel)) {
    reasons.push({
      kind: "label",
      detail: `missing pickup label "${pickupLabel}"`,
    });
  }
  if (issue.labels.includes(HOLD_LABEL))
    reasons.push({ kind: "label", detail: `carries "${HOLD_LABEL}"` });
  if (issue.labelsTruncated)
    reasons.push({
      kind: "label",
      detail: "issue has more labels than one page holds (partial read)",
    });
  return reasons;
}

function stateReasons(
  issue: LinearCheckIssue,
  claimState: LinearStateInfo | undefined,
): IssueExclusionReason[] {
  if (issue.trashed) return [{ kind: "state", detail: "issue is trashed" }];
  if (CLOSED_TYPES.has(issue.state.type))
    return [
      {
        kind: "state",
        detail: `state "${issue.state.name}" is ${issue.state.type}`,
      },
    ];
  if (
    claimState !== undefined &&
    issue.state.type === "started" &&
    issue.state.id !== claimState.id
  )
    return [
      {
        kind: "state",
        detail: `already in started state "${issue.state.name}" (claim.state is "${claimState.name}")`,
      },
    ];
  return [];
}

function assigneeReasons(
  issue: LinearCheckIssue,
  claimAssignee: ResolvedClaimAssignee | undefined,
): IssueExclusionReason[] {
  if (claimAssignee === undefined || issue.assignee === null) return [];
  if (claimAssignee.mode === "viewer")
    return [
      {
        kind: "assignee",
        detail: `assigned to ${issue.assignee.displayName} (${issue.assignee.id}); with claim.assignee "viewer" a read-only check cannot confirm the write token's user (leave unassigned or set claim.assignee to a user ID)`,
      },
    ];
  if (issue.assignee.id !== claimAssignee.id)
    return [
      {
        kind: "assignee",
        detail: `assigned to ${issue.assignee.displayName} (${issue.assignee.id}), expected unassigned or ${claimAssignee.displayName}`,
      },
    ];
  return [];
}

function blockerReasons(issue: LinearCheckIssue): IssueExclusionReason[] {
  const reasons: IssueExclusionReason[] = issue.blockers
    .filter((b) => !b.trashed && !CLOSED_TYPES.has(b.stateType))
    .map((b) => ({
      kind: "blocked",
      detail: `blocked by open issue ${b.identifier}`,
    }));
  if (issue.blockersTruncated)
    reasons.push({
      kind: "blocked",
      detail:
        "issue has more inverse relations than one page holds (partial read)",
    });
  return reasons;
}

function issueReasons(
  issue: LinearCheckIssue,
  rules: {
    readonly checkedTeamIds: ReadonlySet<string>;
    readonly teamRepositories: Readonly<Record<string, string>> | undefined;
    readonly pickupLabel: string | undefined;
    readonly claimState: LinearStateInfo | undefined;
    readonly claimAssignee: ResolvedClaimAssignee | undefined;
  },
): IssueExclusionReason[] {
  return [
    ...teamReasons(issue, rules.checkedTeamIds, rules.teamRepositories),
    ...labelReasons(issue, rules.pickupLabel),
    ...stateReasons(issue, rules.claimState),
    ...assigneeReasons(issue, rules.claimAssignee),
    ...blockerReasons(issue),
  ];
}

export function classifyCheckIssues(options: {
  readonly issues: readonly LinearCheckIssue[];
  readonly checkedTeamIds: ReadonlySet<string>;
  readonly teamRepositories: Readonly<Record<string, string>> | undefined;
  readonly pickupLabel: string | undefined;
  readonly claimState: LinearStateInfo | undefined;
  readonly claimAssignee: ResolvedClaimAssignee | undefined;
}): {
  readonly offered: readonly OfferedIssueSummary[];
  readonly notOffered: readonly SkippedIssueSummary[];
} {
  const seen = new Map<string, LinearCheckIssue>();
  for (const issue of options.issues) {
    if (!seen.has(issue.id)) seen.set(issue.id, issue);
  }
  const offered: OfferedIssueSummary[] = [];
  const notOffered: SkippedIssueSummary[] = [];
  for (const issue of seen.values()) {
    const summary: OfferedIssueSummary = {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      teamKey: issue.team.key,
      teamId: issue.team.id,
      state: issue.state.name,
      assignee: issue.assignee?.displayName ?? null,
    };
    const reasons = issueReasons(issue, options);
    if (reasons.length === 0) offered.push(summary);
    else notOffered.push({ ...summary, reasons });
  }
  return { offered, notOffered };
}
