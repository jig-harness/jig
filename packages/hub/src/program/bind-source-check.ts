// Scope: pre-write verification and read-only eligibility classification for
// Linear team bindings. Checks organization, team (by key or UUID), repository
// mapping, optional publisher.json claim/settle settings (never reading the
// write key).
import { readFileSync } from "node:fs";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import {
  confirmedRepositories,
  confirmsRepository,
  sameTargetRepository,
  type TargetRepository,
  type TrackerBinding,
} from "../core/source-bindings/mode-record.ts";
import type { GithubRepository } from "../intake/github-reader.ts";
import { object } from "../server/wire.ts";
import {
  BindSourceError,
  type LinearCheckClient,
  type LinearOrgInfo,
  type LinearStateInfo,
  type LinearTeamInfo,
  type LinearUserInfo,
  type LinearWorkspaceInfo,
} from "./bind-source-client.ts";
import { teamsInRegistry } from "./bind-source-route.ts";
import type {
  LabelledRepositories,
  TeamRepositories,
} from "../intake/index.ts";
import { type SourcesConfig, targetOf, teamTargets } from "./sources-config.ts";

const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);
const STATE_NAME = /^[^\p{Cc}]{1,64}$/u;
const ASSIGNEE_ID = /^[^\p{Cc}]{1,128}$/u;

interface PublisherTeamChecks {
  /** Every repository the host may publish the team's work in. */
  readonly targets: readonly string[];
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
  /** Every repository the team maps to: more than one only by label. */
  readonly repositories: readonly GithubRepository[];
  /** Set when the issue's labels choose the repository. */
  readonly mapping: LabelledRepositories | undefined;
  readonly pickupLabel: string | undefined;
  readonly publisherChecked: boolean;
  readonly claimState: LinearStateInfo | undefined;
  readonly settleState: LinearStateInfo | undefined;
  readonly claimAssignee: ResolvedClaimAssignee | undefined;
}

export const repoFullName = (repo: GithubRepository): string =>
  `${repo.owner}/${repo.name}`;

function removeBindingCommand(options: {
  readonly configFile: string;
  readonly teamId: string;
  readonly registryTokenFile?: string | undefined;
  readonly keptByHub?: boolean | undefined;
}): string {
  // The running Hub changes its own bindings; a registry's change while it is stopped.
  if (options.keptByHub)
    return `bind-source ${options.configFile} remove ${options.teamId}`;
  const reg = options.registryTokenFile
    ? ` --registry-token ${options.registryTokenFile}`
    : "";
  return `bind-source ${options.configFile} remove ${options.teamId}${reg} --drained`;
}

function repairBindingCommand(options: {
  readonly configFile: string;
  readonly teamId: string;
  readonly repository: string;
  readonly publisherFile?: string | undefined;
  readonly registryTokenFile?: string | undefined;
  readonly keptByHub: boolean;
}): string {
  if (options.keptByHub)
    return `${removeBindingCommand(options)} && bind-source ${options.configFile} bind ${options.teamId}`;
  const pub = options.publisherFile
    ? ` --publisher ${options.publisherFile}`
    : "";
  const reg = options.registryTokenFile
    ? ` --registry-token ${options.registryTokenFile}`
    : "";
  return `${removeBindingCommand(options)} && bind-source ${options.configFile} bind ${options.teamId} ${options.repository}${pub}${reg} --drained`;
}

/** Refuse to write a team's binding into a registry that nobody named for it. */
export function requireTeamRegistry(sources: SourcesConfig, teamId: string) {
  if (teamsInRegistry(sources) || !sources.linear) return;
  throw new BindSourceError(
    "sources.registries[].trackerInstanceIds",
    `Add organization "${sources.linear.organizationId}" to sources.registries[].trackerInstanceIds. Without a registry, bind the team in the running Hub: bind-source <hub.json> bind ${teamId}`,
  );
}

export function expectedTrackerBinding(
  setup: Pick<VerifiedLinearSetup, "team" | "repository">,
): TrackerBinding {
  return {
    targetRepository: targetOf(setup.repository),
    namespaceKey: setup.team.key,
    namespaceName: setup.team.name,
  };
}

function archivedTeamError(
  team: LinearTeamInfo,
  options?: {
    readonly configFile?: string | undefined;
    readonly registryTokenFile?: string | undefined;
    readonly keptByHub?: boolean | undefined;
  },
): BindSourceError {
  const repair = options?.configFile
    ? ` or remove its binding with: ${removeBindingCommand({
        configFile: options.configFile,
        teamId: team.id,
        registryTokenFile: options.registryTokenFile,
        keptByHub: options.keptByHub,
      })}`
    : "";
  return new BindSourceError(
    "sources.linear.teamIds",
    `Linear team ${team.key} (${team.id}) is archived (archivedAt ${team.archivedAt}); unarchive it in Linear, remove it from sources.linear.teamIds${repair}.`,
  );
}

function matchByKey(
  candidates: readonly LinearTeamInfo[],
  trimmed: string,
): LinearTeamInfo | undefined {
  const exact = candidates.filter((t) => t.key === trimmed);
  if (exact.length === 1 && exact[0]) return exact[0];
  const lower = trimmed.toLowerCase();
  const fold = candidates.filter((t) => t.key.toLowerCase() === lower);
  if (fold.length === 1 && fold[0]) return fold[0];
  if (fold.length > 1)
    throw new BindSourceError(
      "sources.linear.teamIds",
      `Team key "${trimmed}" matches multiple Linear teams; pass the team UUID instead.`,
    );
  return undefined;
}

/** Resolve a Linear team by exact UUID, exact key, or unique case-insensitive key. */
export function resolveLinearTeam(
  teams: readonly LinearTeamInfo[],
  query: string,
  options?: {
    readonly allowArchived?: boolean;
    readonly configFile?: string | undefined;
    readonly registryTokenFile?: string | undefined;
    readonly keptByHub?: boolean | undefined;
  },
): LinearTeamInfo {
  const trimmed = query.trim();
  if (!trimmed)
    throw new BindSourceError(
      "sources.linear.teamIds",
      "Specify a Linear team key or UUID.",
      2,
    );
  const byId = teams.find((t) => t.id === trimmed);
  if (byId) {
    if (byId.archivedAt !== null && !options?.allowArchived)
      throw archivedTeamError(byId, options);
    return byId;
  }
  const active = teams.filter((t) => t.archivedAt === null);
  const activeMatch = matchByKey(active, trimmed);
  if (activeMatch) return activeMatch;
  const archived = teams.filter((t) => t.archivedAt !== null);
  const archivedMatch = matchByKey(archived, trimmed);
  if (archivedMatch) {
    if (!options?.allowArchived)
      throw archivedTeamError(archivedMatch, options);
    return archivedMatch;
  }
  throw new BindSourceError(
    "sources.linear.teamIds",
    `Linear team "${trimmed}" was not found among active or archived teams; check sources.linear.teamIds and sources.linear.tokenFile team access.`,
  );
}

/** Describe drift between an active managed binding and the live team + configured repository. */
export function activeBindingDrift(options: {
  readonly binding: VerifiedBinding;
  readonly instanceId: string;
  readonly team: LinearTeamInfo | undefined;
  /** The mapped repositories. One of them has to be confirmed. */
  readonly repositories: readonly GithubRepository[];
  readonly sources: SourcesConfig;
}): { readonly setting: string; readonly reason: string } | undefined {
  const { binding, instanceId, team, repositories, sources } = options;
  if (binding.mode !== "managed" || binding.pinnedInstanceId !== instanceId)
    return undefined;
  const recorded = binding.trackerBinding;
  const teamLabel = team ? `${team.key} (${team.id})` : "configured team";
  if (recorded === undefined)
    return {
      setting: "sources.linear.teamRepositories",
      reason: `Active binding for Linear team ${teamLabel} at generation ${binding.authorityGeneration} does not record its target repository or team identity.`,
    };
  if (
    repositories.length > 0 &&
    !repositories.some((repository) =>
      confirmsRepository(recorded, targetOf(repository)),
    )
  ) {
    const labelOf = (target: TargetRepository) => {
      const known = (sources.github?.repositories ?? []).find((repository) =>
        sameTargetRepository(targetOf(repository), target),
      );
      const ids = `owner ${target.ownerId}, id ${target.repoId}`;
      return known ? `${repoFullName(known)} (${ids})` : ids;
    };
    const bound = confirmedRepositories(recorded).map(labelOf).join(", ");
    const mapped = repositories.map(targetOf).map(labelOf).join(", ");
    return {
      setting: "sources.linear.teamRepositories",
      reason: `Active binding for Linear team ${teamLabel} at generation ${binding.authorityGeneration} targets repository ${bound}, not ${mapped}.`,
    };
  }
  // A Hub that kept the binding itself recorded the team's ID as its name.
  if (
    team !== undefined &&
    recorded.namespaceKey !== team.id &&
    (recorded.namespaceKey !== team.key || recorded.namespaceName !== team.name)
  )
    return {
      setting: "sources.linear.teamIds",
      reason: `Active binding for Linear team UUID ${team.id} at generation ${binding.authorityGeneration} was bound to team ${recorded.namespaceKey} ("${recorded.namespaceName}"), but Linear now reports ${team.key} ("${team.name}"). Confirm this is the intended team.`,
    };
  return undefined;
}

/** Refuse an active binding whose repository mapping or team identity has drifted, naming the repair command. */
export function assertActiveBindingMatches(options: {
  readonly binding: VerifiedBinding | null;
  readonly instanceId: string;
  readonly setup: VerifiedLinearSetup;
  readonly sources: SourcesConfig;
  readonly configFile: string;
  readonly publisherFile?: string | undefined;
  readonly registryTokenFile?: string | undefined;
  /** The command confirms one more repository, so none has to match yet. */
  readonly addsRepository?: boolean;
}): void {
  if (options.binding === null) return;
  const drift = activeBindingDrift({
    binding: options.binding,
    instanceId: options.instanceId,
    team: options.setup.team,
    repositories: options.addsRepository ? [] : options.setup.repositories,
    sources: options.sources,
  });
  if (!drift) return;
  const repair = repairBindingCommand({
    configFile: options.configFile,
    teamId: options.setup.team.id,
    repository: repoFullName(options.setup.repository),
    publisherFile: options.publisherFile,
    registryTokenFile: options.registryTokenFile,
    keptByHub: !teamsInRegistry(options.sources),
  });
  throw new BindSourceError(
    drift.setting,
    `${drift.reason} Repair by draining and rebinding: ${repair}`,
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

/** The repositories a publisher's team entry names, in either of its forms. */
function publisherTargets(repository: unknown): readonly string[] | undefined {
  if (typeof repository === "string")
    return repository.trim() ? [repository.trim()] : undefined;
  const mapping = object(repository);
  const byLabel = object(mapping?.byLabel);
  if (!mapping || !byLabel) return undefined;
  const { default: fallback, byLabel: _, ...others } = mapping;
  const labels = Object.keys(byLabel);
  // The host refuses these at its start, so a check may not pass them.
  if (
    Object.keys(others).length > 0 ||
    labels.length === 0 ||
    !labels.every((label) => STATE_NAME.test(label))
  )
    return undefined;
  const targets = [
    ...(fallback === undefined ? [] : [fallback]),
    ...Object.values(byLabel),
  ];
  return targets.every((name): name is string => typeof name === "string")
    ? [...new Set(targets)]
    : undefined;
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
  const targets = publisherTargets(team.repository);
  if (!targets)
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
    targets,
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

const named = (repositories: readonly GithubRepository[], name: string) =>
  repositories.find(
    (known) => repoFullName(known).toLowerCase() === name.trim().toLowerCase(),
  );

/** The setting that would map the team to this repository. */
function unmappedRepository(
  repository: GithubRepository,
  { id }: LinearTeamInfo,
  mapping: TeamRepositories | undefined,
): BindSourceError {
  const wanted = `"${repository.repositoryId}" (${repoFullName(repository)})`;
  const setting = `sources.linear.teamRepositories["${id}"]`;
  return new BindSourceError(
    "sources.linear.teamRepositories",
    typeof mapping === "object"
      ? `Name ${wanted} under byLabel or default in ${setting}.`
      : `Set ${setting} to ${wanted}.`,
  );
}

/** Refuse a host that may not publish in every repository the team maps to. */
function assertPublishes(
  publisher: PublisherTeamChecks,
  repositories: readonly GithubRepository[],
  organizationId: string,
  team: LinearTeamInfo,
): void {
  for (const expected of repositories.map(repoFullName))
    if (!publisher.targets.includes(expected))
      throw new BindSourceError(
        `publisher.json: linear.${organizationId}.teams.${team.id}.repository`,
        `publisher.json maps team ${team.key} (${team.id}) to "${publisher.targets.join(", ")}", not "${expected}".`,
      );
  // The host refuses to start with any target it does not list, mapped or not.
  const unlisted = publisher.targets.find(
    (target) => !publisher.repositories.includes(target),
  );
  if (unlisted !== undefined)
    throw new BindSourceError(
      "publisher.json: repositories",
      `Add "${unlisted}" to repositories in publisher.json.`,
    );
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
  if (!linear.teamIds.includes(team.id))
    throw new BindSourceError(
      "sources.linear.teamIds",
      `Add team UUID "${team.id}" (${team.key}) to sources.linear.teamIds.`,
    );

  const repos = sources.github?.repositories ?? [];
  const mapping = linear.teamRepositories?.[team.id];
  const mapped = teamTargets(sources, team.id);
  const repository =
    repositoryArg === undefined ? mapped[0] : named(repos, repositoryArg);
  if (!repository)
    throw new BindSourceError(
      "sources.github.repositories",
      repositoryArg
        ? `Repository "${repositoryArg}" is not configured in sources.github.repositories.`
        : `Map team "${team.id}" (${team.key}) to a configured repository ID in sources.linear.teamRepositories.`,
    );
  if (!mapped.includes(repository))
    throw unmappedRepository(repository, team, mapping);

  const publisher =
    publisherFile === undefined
      ? undefined
      : readPublisherLinearTeam(publisherFile, linear.organizationId, team.id);
  if (publisher)
    assertPublishes(publisher, mapped, linear.organizationId, team);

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
    repositories: mapped,
    mapping: typeof mapping === "object" ? mapping : undefined,
    pickupLabel: linear.pickupLabel,
    publisherChecked: publisher !== undefined,
    claimState,
    settleState,
    claimAssignee,
  };
}
