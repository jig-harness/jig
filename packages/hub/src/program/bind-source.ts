// Scope: `bind-source` CLI command for the installed Hub: binds, lists,
// checks, and removes Linear team source bindings in the authority registry.
// Checks organization, team, configured states, and repository mapping with
// the Linear read key before writing, supports --dry-run, is idempotent, and
// never prints a key or token.
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { GitHubRefStore } from "../adapters/source-bindings/github-ref-store.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import { isRefusal } from "../core/source-bindings/refusals.ts";
import {
  createSourceBindings,
  type SourceBindings,
} from "../core/source-bindings/service.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { type ProvisionConfig, readConfig } from "./config.ts";
import { Refusal } from "./failure.ts";
import { GITHUB_FORGE, type SourcesConfig } from "./sources-config.ts";
import { bindings } from "./sources.ts";
import {
  BindSourceError,
  createBindGitHubApi,
  createLinearCheckClient,
  type LinearCheckIssue,
  type LinearTeamInfo,
} from "./bind-source-client.ts";
import {
  classifyCheckIssues,
  resolveLinearTeam,
  type StateOverrides,
  validateLinearTeamSetup,
  type VerifiedLinearSetup,
} from "./bind-source-check.ts";

const ACTIONS = ["bind", "list", "check", "remove"] as const;
type Action = (typeof ACTIONS)[number];

const USAGE =
  "Usage: bind-source <hub.json> <bind|list|check|remove> [args...] [--publisher <file>] [--registry-token <file>] [--claim-state <state>] [--settle-state <state>] [--claim-assignee <viewer|id>] [--dry-run] [--drained] [--json]";

interface ParsedCli {
  readonly configFile: string;
  readonly action: Action;
  readonly positionals: readonly string[];
  readonly publisherFile?: string | undefined;
  readonly registryTokenFile?: string | undefined;
  readonly overrides: StateOverrides;
  readonly dryRun: boolean;
  readonly drained: boolean;
  readonly json: boolean;
}

function parseCli(args: readonly string[]): ParsedCli {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        publisher: { type: "string" },
        "registry-token": { type: "string" },
        "claim-state": { type: "string" },
        "settle-state": { type: "string" },
        "claim-assignee": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        drained: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
  } catch {
    throw new BindSourceError("usage", USAGE, 2);
  }
  const [configFile, rawAction, ...rest] = parsed.positionals;
  if (!configFile || !rawAction || !ACTIONS.includes(rawAction as Action))
    throw new BindSourceError("usage", USAGE, 2);
  const v = parsed.values;
  const strOpt = (val: unknown) =>
    typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  return {
    configFile,
    action: rawAction as Action,
    positionals: rest,
    publisherFile: strOpt(v.publisher),
    registryTokenFile: strOpt(v["registry-token"]),
    overrides: {
      claimState: strOpt(v["claim-state"]),
      settleState: strOpt(v["settle-state"]),
      claimAssignee: strOpt(v["claim-assignee"]),
    },
    dryRun: v["dry-run"] === true,
    drained: v.drained === true,
    json: v.json === true,
  };
}

function loadHubConfig(configFile: string): {
  readonly config: ProvisionConfig;
  readonly sources: SourcesConfig;
} {
  let config: ProvisionConfig;
  try {
    config = readConfig(configFile, "provision");
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : "invalid configuration";
    throw new BindSourceError(
      "hub.json",
      `Invalid Hub configuration (${detail}).`,
    );
  }
  if (!config.sources)
    throw new BindSourceError(
      "sources",
      "Hub configuration has no sources section; configure sources first.",
    );
  return { config, sources: config.sources };
}

type ReadableBindings = Pick<SourceBindings, "covers" | "verify">;

function missingRegistryError(subject: SourceSubject): BindSourceError {
  return new BindSourceError(
    subject.kind === "tracker"
      ? "sources.registries[].trackerInstanceIds"
      : "sources.registries",
    subject.kind === "tracker"
      ? `No configured registry covers Linear organization "${subject.trackerInstanceId}"; add it to sources.registries[].trackerInstanceIds.`
      : `No configured registry covers repository "${subject.repoId}"; check sources.registries.`,
  );
}

function writableRegistryFor(
  sources: SourcesConfig,
  subject: SourceSubject,
  tokenFile: string,
  setting: string,
  nowMs: () => number,
): SourceBindings {
  const api = createBindGitHubApi({ tokenFile, setting, nowMs });
  const keysOf = (owner: string) =>
    sources.checkpointKeys
      .filter(({ ownerId }) => ownerId === owner)
      .map(({ keyId, publicKey }) => ({ keyId, publicKey }));
  const service = sources.registries
    .map((registry) =>
      createSourceBindings({
        store: new GitHubRefStore({ api, registry, nowMs }),
        location: registry.location,
        nowMs,
        checkpointKeys: keysOf(registry.location.ownerId),
      }),
    )
    .find((entry) => entry.covers(subject));
  if (!service) throw missingRegistryError(subject);
  return service;
}

function registryFor(
  sources: SourcesConfig,
  subject: SourceSubject,
  tokenFile: string,
  setting: string,
  nowMs: () => number,
): ReadableBindings {
  const api = createBindGitHubApi({ tokenFile, setting, nowMs });
  const service = bindings(sources, api, nowMs).find((entry) =>
    entry.covers(subject),
  );
  if (!service) throw missingRegistryError(subject);
  return service;
}

function requireLinearConfig(sources: SourcesConfig) {
  if (!sources.linear)
    throw new BindSourceError(
      "sources.linear",
      "Configure sources.linear in sources.json / hub.json first.",
    );
  return sources.linear;
}

const trackerSubjectOf = (
  organizationId: string,
  teamId: string,
): SourceSubject => ({
  kind: "tracker",
  trackerInstanceId: organizationId,
  trackerNamespace: teamId,
});

const repoSubjectOf = (ownerId: string, repoId: string): SourceSubject => ({
  kind: "repository",
  forgeId: GITHUB_FORGE,
  ownerId,
  repoId,
});

function writeTokenChoice(cli: ParsedCli, sources: SourcesConfig) {
  return {
    tokenFile: cli.registryTokenFile ?? sources.registryTokenFile,
    tokenSetting: cli.registryTokenFile
      ? "--registry-token"
      : "sources.registryTokenFile",
  };
}

function ensureOwnedOrFree(
  before: VerifiedBinding,
  instanceId: string,
  team: LinearTeamInfo,
): void {
  if (before.mode === "managed" && before.pinnedInstanceId !== instanceId)
    throw new BindSourceError(
      "instanceId",
      `Linear team ${team.key} (${team.id}) is held by another Hub ("${before.pinnedInstanceId}"), not "${instanceId}".`,
    );
}

function requireDrained(cli: ParsedCli, verb: string): void {
  if (!cli.drained)
    throw new BindSourceError(
      "--drained",
      `Stop the Hub and dispatcher first, then pass --drained to ${verb} the binding (or --dry-run to preview without writing).`,
    );
}

async function verifyOrThrow(
  service: ReadableBindings,
  subject: SourceSubject,
  setting: string,
): Promise<VerifiedBinding> {
  const answer = await service.verify(subject);
  if (isRefusal(answer))
    throw new BindSourceError(
      setting,
      `Could not verify source binding (${answer.code}); check ${setting} and sources.registries.`,
    );
  return answer;
}

const bindingSummary = (binding: VerifiedBinding, instanceId: string) => ({
  mode: binding.mode,
  pinnedInstanceId:
    binding.mode === "managed" ? binding.pinnedInstanceId : null,
  authorityGeneration: binding.authorityGeneration,
  boundToThisHub:
    binding.mode === "managed" && binding.pinnedInstanceId === instanceId,
});

function formatStates(setup: VerifiedLinearSetup) {
  return {
    claim: setup.claimState
      ? {
          id: setup.claimState.id,
          name: setup.claimState.name,
          type: setup.claimState.type,
        }
      : null,
    settle: setup.settleState
      ? {
          id: setup.settleState.id,
          name: setup.settleState.name,
          type: setup.settleState.type,
        }
      : null,
    assignee: setup.claimAssignee
      ? setup.claimAssignee.mode === "viewer"
        ? { configured: "viewer", id: null, displayName: null }
        : {
            configured: setup.claimAssignee.configured,
            id: setup.claimAssignee.id,
            displayName: setup.claimAssignee.displayName,
          }
      : null,
  };
}

function printBindPlan(result: {
  readonly dryRun: boolean;
  readonly action: "activate" | "unchanged";
  readonly setup: VerifiedLinearSetup;
  readonly before: VerifiedBinding;
  readonly repoBinding: VerifiedBinding;
  readonly instanceId: string;
}) {
  const { dryRun, action, setup, before, repoBinding, instanceId } = result;
  const repo = `${setup.repository.owner}/${setup.repository.name}`;
  const header =
    action === "unchanged"
      ? `Linear team ${setup.team.key} (${setup.team.id}) is already bound to ${instanceId} at generation ${before.authorityGeneration} (no change).`
      : dryRun
        ? `[dry-run] Would bind Linear team ${setup.team.key} (${setup.team.id}) -> ${repo}`
        : `Plan: bind Linear team ${setup.team.key} (${setup.team.id}) -> ${repo} to ${instanceId}`;
  console.log(header);
  console.log(
    `  organization: ${setup.organization.name} (${setup.organization.id})`,
  );
  console.log(
    `  repository:   ${repo} (id ${setup.repository.repositoryId}, binding ${repoBinding.mode})`,
  );
  if (setup.claimState)
    console.log(
      `  claim.state:  ${setup.claimState.name} (${setup.claimState.type})`,
    );
  if (setup.settleState)
    console.log(
      `  settleState:  ${setup.settleState.name} (${setup.settleState.type})`,
    );
  if (setup.claimAssignee)
    console.log(
      `  assignee:     ${
        setup.claimAssignee.mode === "viewer"
          ? "viewer (write token user; leave issues unassigned)"
          : `${setup.claimAssignee.displayName} (${setup.claimAssignee.configured})`
      }`,
    );
  if (!setup.publisherChecked)
    console.log(
      "  publisher:    not checked (pass --publisher <publisher.json> to verify claim/settle states and repository)",
    );
  console.log(
    `  binding:      ${before.mode}@${before.authorityGeneration} -> ${
      action === "activate"
        ? `managed(${instanceId})@${before.authorityGeneration + 1}`
        : `managed(${instanceId})@${before.authorityGeneration}`
    }`,
  );
}

async function openTeamWorkspace(sources: SourcesConfig, teamArg: string) {
  const linear = requireLinearConfig(sources);
  const client = createLinearCheckClient({
    tokenFile: linear.tokenFile,
    organizationId: linear.organizationId,
  });
  const workspace = await client.readWorkspace();
  const team = resolveLinearTeam(workspace.teams, teamArg);
  return { linear, client, workspace, team };
}

function emitJsonPlan(
  action: "activate" | "remove",
  instanceId: string,
  team: LinearTeamInfo,
  before: VerifiedBinding,
  repository?: string,
) {
  console.error(
    JSON.stringify({
      event: "bind-source.plan",
      action,
      instanceId,
      team,
      ...(repository === undefined ? {} : { repository }),
      before: bindingSummary(before, instanceId),
      plannedGeneration: before.authorityGeneration + 1,
    }),
  );
}

async function handleBind(
  cli: ParsedCli,
  config: ProvisionConfig,
  sources: SourcesConfig,
  nowMs: () => number,
) {
  const [teamArg, repoArg] = cli.positionals;
  if (!teamArg || !repoArg || cli.positionals.length !== 2)
    throw new BindSourceError(
      "usage",
      "Usage: bind-source <hub.json> bind <team-key-or-uuid> <owner/repo> [--publisher <file>] [--registry-token <file>] [--dry-run] [--drained] [--json]",
      2,
    );
  const { linear, client, workspace, team } = await openTeamWorkspace(
    sources,
    teamArg,
  );
  const setup = await validateLinearTeamSetup({
    sources,
    workspace,
    team,
    repositoryArg: repoArg,
    publisherFile: cli.publisherFile,
    overrides: cli.overrides,
    client,
  });

  const { tokenFile, tokenSetting } = writeTokenChoice(cli, sources);
  const trackerSubject = trackerSubjectOf(linear.organizationId, team.id);
  const repoSubject = repoSubjectOf(
    setup.repository.ownerId,
    setup.repository.repositoryId,
  );
  const trackerRegistry = writableRegistryFor(
    sources,
    trackerSubject,
    tokenFile,
    tokenSetting,
    nowMs,
  );
  const repoRegistry = registryFor(
    sources,
    repoSubject,
    sources.registryTokenFile,
    "sources.registryTokenFile",
    nowMs,
  );
  const before = await verifyOrThrow(
    trackerRegistry,
    trackerSubject,
    tokenSetting,
  );
  const repoBinding = await verifyOrThrow(
    repoRegistry,
    repoSubject,
    "sources.registryTokenFile",
  );
  const instanceId = config.server.instanceId;
  ensureOwnedOrFree(before, instanceId, team);

  const action =
    before.mode === "managed" ? ("unchanged" as const) : ("activate" as const);
  if (!cli.json)
    printBindPlan({
      dryRun: cli.dryRun,
      action,
      setup,
      before,
      repoBinding,
      instanceId,
    });
  else if (!cli.dryRun && action === "activate")
    emitJsonPlan(
      action,
      instanceId,
      setup.team,
      before,
      `${setup.repository.owner}/${setup.repository.name}`,
    );

  let after: VerifiedBinding | undefined =
    action === "unchanged" ? before : undefined;
  if (!cli.dryRun && action === "activate") {
    requireDrained(cli, "write");
    const activated = await trackerRegistry.activate(trackerSubject, {
      instanceId,
      authorityGeneration: before.authorityGeneration + 1,
      unresolvedSends: 0,
    });
    if (isRefusal(activated))
      throw new BindSourceError(
        tokenSetting,
        `Could not activate Linear team binding (${activated.code}); check ${tokenSetting} write permission.`,
      );
    after = activated;
    if (!cli.json)
      console.log(
        `Confirmed: Linear team ${setup.team.key} (${setup.team.id}) bound to ${instanceId} at generation ${after.authorityGeneration}.`,
      );
  }
  if (!cli.json) return;
  console.log(
    JSON.stringify({
      dryRun: cli.dryRun,
      action,
      instanceId,
      organization: setup.organization,
      team: setup.team,
      repository: {
        name: `${setup.repository.owner}/${setup.repository.name}`,
        repositoryId: setup.repository.repositoryId,
        binding: bindingSummary(repoBinding, instanceId),
      },
      publisherChecked: setup.publisherChecked,
      states: formatStates(setup),
      before: bindingSummary(before, instanceId),
      after: after ? bindingSummary(after, instanceId) : null,
    }),
  );
}

function printRemovePlan(
  dryRun: boolean,
  action: "remove" | "unchanged",
  team: LinearTeamInfo,
  before: VerifiedBinding,
) {
  if (action === "unchanged") {
    console.log(
      `Linear team ${team.key} (${team.id}) is already unmanaged at generation ${before.authorityGeneration} (no change).`,
    );
    return;
  }
  const prefix = dryRun ? "[dry-run] Would remove" : "Plan: remove";
  console.log(
    `${prefix} Linear team ${team.key} (${team.id}) (${before.mode}@${before.authorityGeneration} -> unmanaged@${before.authorityGeneration + 1}).`,
  );
}

function verifyRemoveRepoArg(
  sources: SourcesConfig,
  teamId: string,
  repoArg: string | undefined,
): void {
  if (repoArg === undefined) return;
  const repo = (sources.github?.repositories ?? []).find(
    (r) =>
      `${r.owner}/${r.name}`.toLowerCase() === repoArg.trim().toLowerCase(),
  );
  if (!repo || sources.linear?.teamRepositories?.[teamId] !== repo.repositoryId)
    throw new BindSourceError(
      "sources.linear.teamRepositories",
      `Repository "${repoArg}" does not match sources.linear.teamRepositories["${teamId}"].`,
    );
}

async function executeRemove(options: {
  readonly cli: ParsedCli;
  readonly service: SourceBindings;
  readonly subject: SourceSubject;
  readonly instanceId: string;
  readonly team: LinearTeamInfo;
  readonly before: VerifiedBinding;
  readonly tokenSetting: string;
  readonly nowMs: () => number;
}): Promise<VerifiedBinding> {
  const {
    cli,
    service,
    subject,
    instanceId,
    team,
    before,
    tokenSetting,
    nowMs,
  } = options;
  requireDrained(cli, "remove");
  const removed = await service.remove(subject, {
    instanceId,
    expectedGeneration: before.authorityGeneration,
    unresolvedSends: 0,
    drainedRemoval: {
      authorizedBy: userInfo().username || "operator",
      drainedAtMs: nowMs(),
    },
  });
  if (isRefusal(removed))
    throw new BindSourceError(
      tokenSetting,
      `Could not remove Linear team binding (${removed.code}); check ${tokenSetting} write permission.`,
    );
  if (!cli.json)
    console.log(
      `Confirmed: removed binding for Linear team ${team.key} (${team.id}) (unmanaged at generation ${removed.authorityGeneration}).`,
    );
  return removed;
}

async function handleRemove(
  cli: ParsedCli,
  config: ProvisionConfig,
  sources: SourcesConfig,
  nowMs: () => number,
) {
  const [teamArg, repoArg] = cli.positionals;
  if (!teamArg || cli.positionals.length > 2)
    throw new BindSourceError(
      "usage",
      "Usage: bind-source <hub.json> remove <team-key-or-uuid> [<owner/repo>] [--registry-token <file>] [--dry-run] [--drained] [--json]",
      2,
    );
  const { linear, workspace, team } = await openTeamWorkspace(sources, teamArg);
  verifyRemoveRepoArg(sources, team.id, repoArg);

  const { tokenFile, tokenSetting } = writeTokenChoice(cli, sources);
  const subject = trackerSubjectOf(linear.organizationId, team.id);
  const service = writableRegistryFor(
    sources,
    subject,
    tokenFile,
    tokenSetting,
    nowMs,
  );
  const before = await verifyOrThrow(service, subject, tokenSetting);
  const instanceId = config.server.instanceId;
  ensureOwnedOrFree(before, instanceId, team);

  const action =
    before.mode === "unmanaged" ? ("unchanged" as const) : ("remove" as const);
  if (!cli.json) printRemovePlan(cli.dryRun, action, team, before);
  else if (!cli.dryRun && action === "remove")
    emitJsonPlan(action, instanceId, team, before);

  const after =
    action === "unchanged"
      ? before
      : cli.dryRun
        ? undefined
        : await executeRemove({
            cli,
            service,
            subject,
            instanceId,
            team,
            before,
            tokenSetting,
            nowMs,
          });
  if (!cli.json) return;
  console.log(
    JSON.stringify({
      dryRun: cli.dryRun,
      action,
      instanceId,
      organization: workspace.organization,
      team,
      before: bindingSummary(before, instanceId),
      after: after ? bindingSummary(after, instanceId) : null,
    }),
  );
}

async function listGithubBindings(
  sources: SourcesConfig,
  instanceId: string,
  nowMs: () => number,
) {
  const rows = [];
  for (const repo of sources.github?.repositories ?? []) {
    const subject = repoSubjectOf(repo.ownerId, repo.repositoryId);
    const svc = registryFor(
      sources,
      subject,
      sources.registryTokenFile,
      "sources.registryTokenFile",
      nowMs,
    );
    const verified = await verifyOrThrow(
      svc,
      subject,
      "sources.registryTokenFile",
    );
    rows.push({
      repository: `${repo.owner}/${repo.name}`,
      repositoryId: repo.repositoryId,
      ...bindingSummary(verified, instanceId),
    });
  }
  return rows;
}

async function listLinearBindings(
  sources: SourcesConfig,
  instanceId: string,
  nowMs: () => number,
) {
  const linear = sources.linear;
  if (!linear) return [];
  const repoById = new Map(
    (sources.github?.repositories ?? []).map((r) => [r.repositoryId, r]),
  );
  const client = createLinearCheckClient({
    tokenFile: linear.tokenFile,
    organizationId: linear.organizationId,
  });
  const workspace = await client.readWorkspace();
  const teamById = new Map(workspace.teams.map((t) => [t.id, t]));
  const rows = [];
  for (const teamId of linear.teamIds) {
    const subject = trackerSubjectOf(linear.organizationId, teamId);
    const svc = registryFor(
      sources,
      subject,
      sources.registryTokenFile,
      "sources.registryTokenFile",
      nowMs,
    );
    const verified = await verifyOrThrow(
      svc,
      subject,
      "sources.registryTokenFile",
    );
    const repoId = linear.teamRepositories?.[teamId] ?? null;
    const repo = repoId ? repoById.get(repoId) : undefined;
    const info = teamById.get(teamId);
    rows.push({
      organizationId: linear.organizationId,
      teamId,
      teamKey: info?.key ?? null,
      teamName: info?.name ?? null,
      repositoryId: repoId,
      repository: repo ? `${repo.owner}/${repo.name}` : null,
      ...bindingSummary(verified, instanceId),
    });
  }
  return rows;
}

async function handleList(
  cli: ParsedCli,
  config: ProvisionConfig,
  sources: SourcesConfig,
  nowMs: () => number,
) {
  if (cli.positionals.length !== 0)
    throw new BindSourceError(
      "usage",
      "Usage: bind-source <hub.json> list [--json]",
      2,
    );
  const instanceId = config.server.instanceId;
  const githubRows = await listGithubBindings(sources, instanceId, nowMs);
  const linearRows = await listLinearBindings(sources, instanceId, nowMs);
  if (cli.json) {
    console.log(
      JSON.stringify({ instanceId, github: githubRows, linear: linearRows }),
    );
    return;
  }
  console.log(`Hub instance: ${instanceId}`);
  for (const row of linearRows) {
    const holder = row.pinnedInstanceId ? ` [${row.pinnedInstanceId}]` : "";
    console.log(
      `linear  ${row.teamKey ?? "?"} (${row.teamId}) -> ${row.repository ?? "(unmapped)"}  ${row.mode}@${row.authorityGeneration}${holder}`,
    );
  }
  for (const row of githubRows) {
    const holder = row.pinnedInstanceId ? ` [${row.pinnedInstanceId}]` : "";
    console.log(
      `github  ${row.repository} (${row.repositoryId})  ${row.mode}@${row.authorityGeneration}${holder}`,
    );
  }
}

async function handleCheck(
  cli: ParsedCli,
  config: ProvisionConfig,
  sources: SourcesConfig,
  nowMs: () => number,
) {
  const [teamArg, repoArg] = cli.positionals;
  if (cli.positionals.length > 2)
    throw new BindSourceError(
      "usage",
      "Usage: bind-source <hub.json> check [<team-key-or-uuid>] [<owner/repo>] [--publisher <file>] [--claim-state <state>] [--settle-state <state>] [--claim-assignee <viewer|id>] [--json]",
      2,
    );
  const linear = sources.linear;
  if (!linear)
    throw new BindSourceError(
      "sources.linear",
      "Configure sources.linear in sources.json / hub.json first.",
    );
  const client = createLinearCheckClient({
    tokenFile: linear.tokenFile,
    organizationId: linear.organizationId,
  });
  const workspace = await client.readWorkspace();
  const targetTeam: LinearTeamInfo =
    teamArg !== undefined
      ? resolveLinearTeam(workspace.teams, teamArg)
      : (() => {
          if (linear.teamIds.length !== 1 || !linear.teamIds[0])
            throw new BindSourceError(
              "usage",
              "Multiple teams are configured in sources.linear.teamIds; name the team key or UUID to check.",
              2,
            );
          return resolveLinearTeam(workspace.teams, linear.teamIds[0]);
        })();

  const setup = await validateLinearTeamSetup({
    sources,
    workspace,
    team: targetTeam,
    repositoryArg: repoArg,
    publisherFile: cli.publisherFile,
    overrides: cli.overrides,
    client,
  });

  const instanceId = config.server.instanceId;
  const trackerSubject: SourceSubject = {
    kind: "tracker",
    trackerInstanceId: linear.organizationId,
    trackerNamespace: targetTeam.id,
  };
  const repoSubject: SourceSubject = {
    kind: "repository",
    forgeId: GITHUB_FORGE,
    ownerId: setup.repository.ownerId,
    repoId: setup.repository.repositoryId,
  };
  const trackerBinding = await verifyOrThrow(
    registryFor(
      sources,
      trackerSubject,
      sources.registryTokenFile,
      "sources.registryTokenFile",
      nowMs,
    ),
    trackerSubject,
    "sources.registryTokenFile",
  );
  const repoBinding = await verifyOrThrow(
    registryFor(
      sources,
      repoSubject,
      sources.registryTokenFile,
      "sources.registryTokenFile",
      nowMs,
    ),
    repoSubject,
    "sources.registryTokenFile",
  );

  const teamIssues = await client.readTeamIssues(targetTeam.id);
  const labeledIssues =
    linear.pickupLabel !== undefined
      ? await client.readLabeledIssues(linear.pickupLabel)
      : { issues: [] as readonly LinearCheckIssue[], truncated: false };

  const classified = classifyCheckIssues({
    issues: [...teamIssues.issues, ...labeledIssues.issues],
    checkedTeamIds: new Set([targetTeam.id]),
    teamRepositories: linear.teamRepositories,
    pickupLabel: linear.pickupLabel,
    claimState: setup.claimState,
    claimAssignee: setup.claimAssignee,
  });

  const report = {
    readOnly: true,
    instanceId,
    organization: setup.organization,
    team: setup.team,
    repository: {
      name: `${setup.repository.owner}/${setup.repository.name}`,
      repositoryId: setup.repository.repositoryId,
    },
    pickupLabel: setup.pickupLabel ?? null,
    publisherChecked: setup.publisherChecked,
    states: formatStates(setup),
    binding: {
      team: bindingSummary(trackerBinding, instanceId),
      repository: bindingSummary(repoBinding, instanceId),
    },
    truncated: teamIssues.truncated || labeledIssues.truncated,
    offered: classified.offered,
    notOffered: classified.notOffered,
  };

  if (cli.json) {
    console.log(JSON.stringify(report));
    return;
  }
  console.log(
    `Check Linear team ${setup.team.key} (${setup.team.id}) -> ${report.repository.name} (read-only)`,
  );
  console.log(
    `  binding: team=${report.binding.team.mode}@${report.binding.team.authorityGeneration}, repository=${report.binding.repository.mode}@${report.binding.repository.authorityGeneration}`,
  );
  if (!report.binding.team.boundToThisHub)
    console.log(
      `  note: team ${setup.team.key} is not yet bound to ${instanceId}; bind it before the Hub will offer these issues.`,
    );
  if (!report.binding.repository.boundToThisHub)
    console.log(
      `  note: repository ${report.repository.name} is not yet bound to ${instanceId}.`,
    );
  if (!report.publisherChecked)
    console.log(
      "  note: publisher.json was not checked (pass --publisher <file> to check claim.state, claim.assignee, and settleState).",
    );
  if (report.truncated)
    console.log(
      "  warning: issue listing hit the page limit; results are partial and some workspace issues were not inspected.",
    );
  console.log(`Would be offered (${report.offered.length}):`);
  for (const item of report.offered)
    console.log(`  + ${item.identifier} [${item.state}] ${item.title}`);
  console.log(`Would not be offered (${report.notOffered.length}):`);
  for (const item of report.notOffered) {
    const why = item.reasons.map((r) => `${r.kind}: ${r.detail}`).join("; ");
    console.log(
      `  - ${item.identifier} (${item.teamKey}) [${item.state}] ${why}`,
    );
  }
}

export async function runBindSource(args: readonly string[]): Promise<void> {
  const nowMs = createSystemClock().wallMs;
  try {
    const cli = parseCli(args);
    const { config, sources } = loadHubConfig(cli.configFile);
    if (cli.action === "bind") await handleBind(cli, config, sources, nowMs);
    else if (cli.action === "remove")
      await handleRemove(cli, config, sources, nowMs);
    else if (cli.action === "list")
      await handleList(cli, config, sources, nowMs);
    else await handleCheck(cli, config, sources, nowMs);
  } catch (error) {
    if (error instanceof BindSourceError) {
      console.error(`${error.setting}: ${error.message}`);
      process.exitCode = error.exitCode;
      return;
    }
    if (error instanceof Refusal) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    console.error("bind-source: internal error");
    process.exitCode = 1;
  }
}
