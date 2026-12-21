// Scope: `bind-source` CLI command for the installed Hub. Bindings that no named
// registry holds are changed by the running Hub, which keeps them itself. For
// the others it binds, lists, checks, and removes Linear team source bindings
// in the authority registry.
// Checks organization, team, configured states, and repository mapping with
// the Linear read key before writing, supports --dry-run, is idempotent, and
// never prints a key or token.
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { GitHubRefStore } from "../adapters/source-bindings/github-ref-store.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import { coverageProblem } from "../core/source-bindings/registry-location.ts";
import { isRefusal } from "../core/source-bindings/refusals.ts";
import {
  createSourceBindings,
  type SourceBindings,
} from "../core/source-bindings/service.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { administer, askHub } from "./administration-cli.ts";
import { type ProvisionConfig, readConfig } from "./config.ts";
import { Refusal } from "./failure.ts";
import type { KnownBinding } from "./source-binding-commands.ts";
import {
  GITHUB_FORGE,
  inNamedRegistry,
  registryTokenFile,
  type SourcesConfig,
} from "./sources-config.ts";
import { registriesOf } from "./sources.ts";
import {
  asksRunningHub,
  isOfTheHub,
  teamsInRegistry,
} from "./bind-source-route.ts";
import {
  BindSourceError,
  createBindGitHubApi,
  createLinearCheckClient,
  type LinearCheckIssue,
  type LinearTeamInfo,
} from "./bind-source-client.ts";
import {
  activeBindingDrift,
  assertActiveBindingMatches,
  expectedTrackerBinding,
  requireTeamRegistry,
  resolveLinearTeam,
  type StateOverrides,
  validateLinearTeamSetup,
} from "./bind-source-check.ts";
import {
  bindingSummary,
  classifyCheckIssues,
  emitJsonPlan,
  formatStates,
  printBindPlan,
  printRemovePlan,
} from "./bind-source-preview.ts";

const ACTIONS = [
  "bind",
  "list",
  "check",
  "remove",
  "confirm",
  "to-registry",
  "from-registry",
] as const;
type Action = (typeof ACTIONS)[number];

const HUB_OFFER_LIMITATIONS =
  "The running Hub also checks stops, holds, running work, limits, and host readiness, so it may offer fewer issues.";

const USAGE = `Usage: bind-source <hub.json> <bind|remove> <owner/repo or team ID>
       bind-source <hub.json> list
       bind-source <hub.json> confirm <owner>
       bind-source <hub.json> to-registry <owner> --registry-token <file>
       bind-source <hub.json> from-registry <owner> --without-outside-check
These ask the running Hub, which keeps the bindings of an owner without a registry.

For a Linear team whose organization has a named registry:
       bind-source <hub.json> <bind|list|check|remove> [args...] [--publisher <file>] [--registry-token <file>] [--claim-state <state>] [--settle-state <state>] [--claim-assignee <viewer|id>] [--dry-run] [--drained] [--json] [--help]

check reports matches in Linear right now using read-only queries.
${HUB_OFFER_LIMITATIONS}`;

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

function parseCli(args: readonly string[]): ParsedCli | undefined {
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
        "without-outside-check": { type: "boolean" },
        json: { type: "boolean", default: false },
        help: { type: "boolean" },
      },
    });
  } catch {
    throw new BindSourceError("usage", USAGE, 2);
  }
  if (parsed.values.help) {
    console.log(USAGE);
    return undefined;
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

function readCredentialOf(
  sources: SourcesConfig,
  ownerId: string,
): { readonly tokenFile: string; readonly setting: string } {
  if (sources.registryTokenFile !== undefined)
    return {
      tokenFile: sources.registryTokenFile,
      setting: "sources.registryTokenFile",
    };
  try {
    return {
      tokenFile: registryTokenFile(sources, ownerId),
      setting: `sources.github.owners (owner ${ownerId})`,
    };
  } catch {
    throw new BindSourceError(
      "sources.github.owners",
      `No configured tokenFile for GitHub owner "${ownerId}"; add it to sources.github.owners.`,
    );
  }
}

function registryOwnerId(
  sources: SourcesConfig,
  subject: SourceSubject,
): string | undefined {
  const named = sources.registries.find(
    (entry) => coverageProblem(entry.location, subject) === null,
  );
  if (named) return named.location.ownerId;
  return subject.kind === "repository" ? subject.ownerId : undefined;
}

function writableRegistryFor(
  sources: SourcesConfig,
  subject: SourceSubject,
  cliRegistryTokenFile: string | undefined,
  nowMs: () => number,
): { readonly service: SourceBindings; readonly setting: string } {
  const registry = sources.registries.find(
    (entry) => coverageProblem(entry.location, subject) === null,
  );
  if (!registry) throw missingRegistryError(subject);
  const cred =
    cliRegistryTokenFile !== undefined
      ? { tokenFile: cliRegistryTokenFile, setting: "--registry-token" }
      : readCredentialOf(sources, registry.location.ownerId);
  const api = createBindGitHubApi({
    tokenFile: cred.tokenFile,
    setting: cred.setting,
    nowMs,
  });
  const keys = sources.checkpointKeys
    .filter(({ ownerId }) => ownerId === registry.location.ownerId)
    .map(({ keyId, publicKey }) => ({ keyId, publicKey }));
  const service = createSourceBindings({
    store: new GitHubRefStore({ api, registry, nowMs }),
    location: registry.location,
    nowMs,
    checkpointKeys: keys,
  });
  return { service, setting: cred.setting };
}

function registryFor(
  sources: SourcesConfig,
  subject: SourceSubject,
  nowMs: () => number,
): { readonly service: ReadableBindings; readonly setting: string } {
  const ownerId = registryOwnerId(sources, subject);
  const setting =
    sources.registryTokenFile !== undefined
      ? "sources.registryTokenFile"
      : ownerId !== undefined
        ? `sources.github.owners (owner ${ownerId})`
        : "sources.github.owners";
  const apis = new Map<string, ReturnType<typeof createBindGitHubApi>>();
  const apiOf = (owner: string) => {
    let existing = apis.get(owner);
    if (!existing) {
      const cred = readCredentialOf(sources, owner);
      existing = createBindGitHubApi({
        tokenFile: cred.tokenFile,
        setting: cred.setting,
        nowMs,
      });
      apis.set(owner, existing);
    }
    return existing;
  };
  const { named, conventional } = registriesOf(sources, apiOf, nowMs);
  const service = [...named, ...conventional.values()].find((entry) =>
    entry.covers(subject),
  );
  if (!service) throw missingRegistryError(subject);
  return { service, setting };
}

/** What the running Hub says of a source that no named registry holds. */
async function askBinding(
  config: ProvisionConfig,
  subject: SourceSubject,
  target: string,
): Promise<VerifiedBinding> {
  let answer: Awaited<ReturnType<typeof askHub>>;
  try {
    answer = await askHub(config, { command: "bind-source-read", target });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    throw new BindSourceError(
      "hub-unreachable",
      `The Hub keeps the binding of ${target} itself, so it has to run. Start it and try again.`,
    );
  }
  if (!answer.ok) throw new BindSourceError(answer.code, answer.reason);
  const { isBound, authorityGeneration, trackerBinding } =
    answer.value as KnownBinding;
  const facts = { subject, authorityGeneration, head: "", verifiedAtMs: 0 };
  return isBound
    ? {
        ...facts,
        mode: "managed",
        pinnedInstanceId: config.server.instanceId,
        ...(trackerBinding ? { trackerBinding } : {}),
      }
    : { ...facts, mode: "unmanaged", proof: "explicit-record" };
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

async function openTeamWorkspace(
  sources: SourcesConfig,
  teamArg: string,
  options?: {
    readonly allowArchived?: boolean;
    readonly allowMissingConfiguredId?: boolean;
    readonly configFile?: string | undefined;
    readonly registryTokenFile?: string | undefined;
  },
) {
  const linear = requireLinearConfig(sources);
  const client = createLinearCheckClient({
    tokenFile: linear.tokenFile,
    organizationId: linear.organizationId,
  });
  const workspace = await client.readWorkspace();
  let team: LinearTeamInfo;
  try {
    team = resolveLinearTeam(workspace.teams, teamArg, options);
  } catch (error) {
    const trimmed = teamArg.trim();
    if (options?.allowMissingConfiguredId && linear.teamIds.includes(trimmed)) {
      team = { id: trimmed, key: trimmed, name: trimmed, archivedAt: null };
    } else {
      throw error;
    }
  }
  return { linear, client, workspace, team };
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
    {
      configFile: cli.configFile,
      registryTokenFile: cli.registryTokenFile,
    },
  );
  requireTeamRegistry(sources, team.id);
  const setup = await validateLinearTeamSetup({
    sources,
    workspace,
    team,
    repositoryArg: repoArg,
    publisherFile: cli.publisherFile,
    overrides: cli.overrides,
    client,
  });

  const trackerSubject = trackerSubjectOf(linear.organizationId, team.id);
  const repoSubject = repoSubjectOf(
    setup.repository.ownerId,
    setup.repository.repositoryId,
  );
  const { service: trackerRegistry, setting: tokenSetting } =
    writableRegistryFor(sources, trackerSubject, cli.registryTokenFile, nowMs);
  const { service: repoRegistry, setting: repoSetting } = registryFor(
    sources,
    repoSubject,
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
    repoSetting,
  );
  const instanceId = config.server.instanceId;
  ensureOwnedOrFree(before, instanceId, team);
  assertActiveBindingMatches({
    binding: before,
    instanceId,
    setup,
    sources,
    configFile: cli.configFile,
    publisherFile: cli.publisherFile,
    registryTokenFile: cli.registryTokenFile,
  });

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
      trackerBinding: expectedTrackerBinding(setup),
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
  const { linear, workspace, team } = await openTeamWorkspace(
    sources,
    teamArg,
    {
      allowArchived: true,
      allowMissingConfiguredId: true,
      configFile: cli.configFile,
      registryTokenFile: cli.registryTokenFile,
    },
  );
  verifyRemoveRepoArg(sources, team.id, repoArg);

  const subject = trackerSubjectOf(linear.organizationId, team.id);
  const { service, setting: tokenSetting } = writableRegistryFor(
    sources,
    subject,
    cli.registryTokenFile,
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
    const { service: svc, setting } = registryFor(sources, subject, nowMs);
    const verified = await verifyOrThrow(svc, subject, setting);
    rows.push({
      repository: `${repo.owner}/${repo.name}`,
      repositoryId: repo.repositoryId,
      ...bindingSummary(verified, instanceId),
    });
  }
  return rows;
}

function linearBindingRow(options: {
  readonly organizationId: string;
  readonly teamId: string;
  readonly info: LinearTeamInfo | undefined;
  readonly repoId: string | null;
  readonly repo: { readonly owner: string; readonly name: string } | undefined;
  readonly verified: VerifiedBinding;
  readonly instanceId: string;
  readonly driftReason: string | null;
}) {
  const { organizationId, teamId, info, repoId, repo, verified, instanceId } =
    options;
  const recorded =
    verified.mode === "managed" ? verified.trackerBinding : undefined;
  return {
    organizationId,
    teamId,
    teamKey: info?.key ?? null,
    teamName: info?.name ?? null,
    archivedAt: info?.archivedAt ?? null,
    repositoryId: repoId,
    repository: repo ? `${repo.owner}/${repo.name}` : null,
    boundRepositoryId: recorded?.targetRepository.repoId ?? null,
    boundTeamKey: recorded?.namespaceKey ?? null,
    boundTeamName: recorded?.namespaceName ?? null,
    drift: options.driftReason,
    ...bindingSummary(verified, instanceId),
  };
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
    const { service: svc, setting } = registryFor(sources, subject, nowMs);
    const verified = await verifyOrThrow(svc, subject, setting);
    const repoId = linear.teamRepositories?.[teamId] ?? null;
    const repo = repoId ? repoById.get(repoId) : undefined;
    const info = teamById.get(teamId);
    const drift = activeBindingDrift({
      binding: verified,
      instanceId,
      team: info,
      repository: repo,
      sources,
    });
    rows.push(
      linearBindingRow({
        organizationId: linear.organizationId,
        teamId,
        info,
        repoId,
        repo,
        verified,
        instanceId,
        driftReason: drift?.reason ?? null,
      }),
    );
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
    const archived = row.archivedAt ? " [archived]" : "";
    const drift = row.drift ? ` [DRIFT: ${row.drift}]` : "";
    console.log(
      `linear  ${row.teamKey ?? "?"} (${row.teamId}) -> ${row.repository ?? "(unmapped)"}  ${row.mode}@${row.authorityGeneration}${holder}${archived}${drift}`,
    );
  }
  for (const row of githubRows) {
    const holder = row.pinnedInstanceId ? ` [${row.pinnedInstanceId}]` : "";
    console.log(
      `github  ${row.repository} (${row.repositoryId})  ${row.mode}@${row.authorityGeneration}${holder}`,
    );
  }
}

function resolveCheckTeam(
  cli: ParsedCli,
  teams: readonly LinearTeamInfo[],
  configuredIds: readonly string[],
  keptByHub: boolean,
): LinearTeamInfo {
  const [teamArg] = cli.positionals;
  const opts = {
    configFile: cli.configFile,
    registryTokenFile: cli.registryTokenFile,
    keptByHub,
  };
  if (teamArg !== undefined) return resolveLinearTeam(teams, teamArg, opts);
  if (configuredIds.length !== 1 || !configuredIds[0])
    throw new BindSourceError(
      "usage",
      "Multiple teams are configured in sources.linear.teamIds; name the team key or UUID to check.",
      2,
    );
  return resolveLinearTeam(teams, configuredIds[0], opts);
}

function printCheckReport(
  instanceId: string,
  report: {
    readonly team: LinearTeamInfo;
    readonly repository: { readonly name: string };
    readonly publisherChecked: boolean;
    readonly binding: {
      readonly team: ReturnType<typeof bindingSummary>;
      readonly repository: ReturnType<typeof bindingSummary>;
    };
    readonly truncated: boolean;
    readonly hubOfferLimitations: string;
    readonly linearMatches: readonly {
      readonly identifier: string;
      readonly state: string;
      readonly title: string;
      readonly claimRefusals?: readonly {
        readonly kind: string;
        readonly detail: string;
      }[];
    }[];
    readonly linearExclusions: readonly {
      readonly identifier: string;
      readonly teamKey: string;
      readonly state: string;
      readonly reasons: readonly {
        readonly kind: string;
        readonly detail: string;
      }[];
    }[];
  },
) {
  console.log(
    `Check Linear team ${report.team.key} (${report.team.id}) -> ${report.repository.name} (read-only)`,
  );
  console.log(
    `  binding: team=${report.binding.team.mode}@${report.binding.team.authorityGeneration}, repository=${report.binding.repository.mode}@${report.binding.repository.authorityGeneration}`,
  );
  if (!report.binding.team.boundToThisHub)
    console.log(
      `  note: team ${report.team.key} is not yet bound to ${instanceId}; a binding is required for Hub offers.`,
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
  console.log(report.hubOfferLimitations);
  console.log(`Matches in Linear (${report.linearMatches.length}):`);
  for (const item of report.linearMatches) {
    const claimNote =
      item.claimRefusals && item.claimRefusals.length > 0
        ? ` [claim refusal: ${item.claimRefusals.map((r) => `${r.kind}: ${r.detail}`).join("; ")}]`
        : "";
    console.log(
      `  + ${item.identifier} [${item.state}] ${item.title}${claimNote}`,
    );
  }
  console.log(`Excluded by Linear checks (${report.linearExclusions.length}):`);
  for (const item of report.linearExclusions) {
    const why = item.reasons.map((r) => `${r.kind}: ${r.detail}`).join("; ");
    console.log(
      `  - ${item.identifier} (${item.teamKey}) [${item.state}] ${why}`,
    );
  }
}

async function handleCheck(
  cli: ParsedCli,
  config: ProvisionConfig,
  sources: SourcesConfig,
  nowMs: () => number,
) {
  const [, repoArg] = cli.positionals;
  if (cli.positionals.length > 2)
    throw new BindSourceError(
      "usage",
      "Usage: bind-source <hub.json> check [<team-key-or-uuid>] [<owner/repo>] [--publisher <file>] [--claim-state <state>] [--settle-state <state>] [--claim-assignee <viewer|id>] [--json]",
      2,
    );
  const linear = requireLinearConfig(sources);
  const client = createLinearCheckClient({
    tokenFile: linear.tokenFile,
    organizationId: linear.organizationId,
  });
  const workspace = await client.readWorkspace();
  const targetTeam = resolveCheckTeam(
    cli,
    workspace.teams,
    linear.teamIds,
    !teamsInRegistry(sources),
  );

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
  const trackerSubject = trackerSubjectOf(linear.organizationId, targetTeam.id);
  const repoSubject = repoSubjectOf(
    setup.repository.ownerId,
    setup.repository.repositoryId,
  );
  const bindingOf = (subject: SourceSubject, source: string) => {
    if (!inNamedRegistry(sources, subject))
      return askBinding(config, subject, source);
    const { service, setting } = registryFor(sources, subject, nowMs);
    return verifyOrThrow(service, subject, setting);
  };
  const trackerBinding = await bindingOf(trackerSubject, targetTeam.id);
  const repoBinding = await bindingOf(
    repoSubject,
    `${setup.repository.owner}/${setup.repository.name}`,
  );
  assertActiveBindingMatches({
    binding: trackerBinding,
    instanceId,
    setup,
    sources,
    configFile: cli.configFile,
    publisherFile: cli.publisherFile,
    registryTokenFile: cli.registryTokenFile,
  });

  const teamIssues = await client.readTeamIssues(targetTeam.id);
  const labeledIssues =
    linear.pickupLabel !== undefined
      ? await client.readLabeledIssues(linear.pickupLabel)
      : { issues: [] as readonly LinearCheckIssue[], truncated: false };

  const classified = classifyCheckIssues({
    organizationId: linear.organizationId,
    repository: setup.repository,
    issues: [...teamIssues.issues, ...labeledIssues.issues],
    checkedTeamIds: new Set([targetTeam.id]),
    teamRepositories: linear.teamRepositories,
    pickupLabel: linear.pickupLabel,
    claimState: setup.claimState,
    claimAssignee: setup.claimAssignee,
    nowMs: nowMs(),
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
    hubOfferLimitations: HUB_OFFER_LIMITATIONS,
    ...classified,
  };

  if (cli.json) {
    console.log(JSON.stringify(report));
    return;
  }
  printCheckReport(instanceId, report);
}

export async function runBindSource(args: readonly string[]): Promise<void> {
  const nowMs = createSystemClock().wallMs;
  try {
    const cli = parseCli(args);
    if (!cli) return;
    const { config, sources } = loadHubConfig(cli.configFile);
    if (isOfTheHub(cli.action)) await administer("bind-source", [...args]);
    else if (asksRunningHub(cli, args, sources))
      await administer("bind-source", [
        cli.configFile,
        cli.action,
        ...cli.positionals,
      ]);
    else if (cli.action === "bind")
      await handleBind(cli, config, sources, nowMs);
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
