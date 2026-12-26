// Scope: the `sources` part of the configuration file: which repositories and
// teams the Hub reads, the registries that bind them, and the files that hold
// each source's secrets. A problem names the field, never its value.
import { sourceKindOf } from "@jig/protocol/source-kind";
import type { TargetRepository } from "../core/source-bindings/mode-record.ts";
import { createPrivateKey, sign } from "node:crypto";
import { type BigIntStats, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  type ConfiguredRegistry,
  parseRegistryConfiguration,
} from "../adapters/source-bindings/registry-configuration.ts";
import {
  type CheckpointPublicKey,
  checkpointKeysProblem,
} from "../core/source-bindings/signing.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import type { ConnectorRepository } from "../identity/connector-grant.ts";
import { faultKind, type IntakeDefect } from "../intake/index.ts";
import type { GithubRepository } from "../intake/github-reader.ts";
import type { JiraProject } from "../intake/jira-facts.ts";
import {
  mappedRepositories,
  type TeamRepositories,
} from "../intake/team-repositories.ts";
import {
  endsWithin,
  LAST_USE_MS,
  parseToken,
  type StoredToken,
} from "@jig/protocol/token-file";
import { subjectId } from "../storage/index.ts";
import { Refusal } from "./failure.ts";
import { contractId, exact, fail, forgeName, list, path } from "./fields.ts";
import { HOLD_LABEL } from "./issue-offers.ts";
import {
  readSecretFile,
  readSecretFileWithStamp,
  sameSecretFileStamp,
  type SecretFileStamp,
  secretFileStamp,
} from "./secret-file.ts";

/** The one forge a registry and a repository can be on. */
export const GITHUB_FORGE = "github.com";

/** A label as the Hub stores it: one line without spaces around it. */
const LABEL = /^(?=.{1,64}$)[^\s\p{Cc}](?:[^\p{Cc}]*[^\s\p{Cc}])?$/u;
/** Every source adds to the time a verified binding is reused. */
const MAX_SUBJECTS = 50;
const MAX_REPOSITORY_LABELS = 100;
/** Each owner takes two breaker keys, and one Hub registers 64 at most. */
const MAX_OWNERS = 20;
const MAX_CHECKPOINT_KEYS = 50;
/** As many as one Hub registers breaker keys. */
const MAX_BREAKERS = 64;
const MAX_CALLS_PER_HOUR = 100_000;
/** The old and the new one, while a source changes over. */
const MAX_WEBHOOK_SECRETS = 2;
const MIN_SECRET_LENGTH = 16;

interface SourceAccess {
  readonly webhookSecretFiles: readonly string[];
  readonly callsPerHour: number;
}

/** A GitHub owner this Hub reads for, and the one file that holds its
 * credential. Nothing of another owner is ever read with it. */
export interface GithubOwner {
  readonly ownerId: string;
  readonly tokenFile: string;
}

/** A key that may sign the checkpoints of one owner's registry. */
export interface OwnerCheckpointKey extends Readonly<CheckpointPublicKey> {
  readonly ownerId: string;
}

/** What the operator declares about one breaker key: whether it has a cheap,
 * authenticated, read-only recovery check. A key without one waits for an
 * operator when it is held; a start with one makes that key due for its check. */
export interface BreakerEntry {
  readonly key: string;
  readonly safeCheck: boolean;
}

export interface SourcesConfig {
  readonly registries: readonly ConfiguredRegistry[];
  readonly checkpointKeys: readonly OwnerCheckpointKey[];
  /** The breaker keys whose safe check the operator declares. Every other key
   * keeps its own. */
  readonly breakers?: readonly BreakerEntry[];
  /** One credential for every registry. Without it, each owner's token file also
   * reads that owner's registry, if there is one. */
  readonly registryTokenFile?: string;
  readonly github?: SourceAccess & {
    /** Every owner of a repository, each with its own credential. */
    readonly owners: readonly GithubOwner[];
    readonly repositories: readonly GithubRepository[];
    /** An open issue with this label may be offered without a command. */
    readonly pickupLabel?: string;
    readonly app?: { readonly id: string; readonly privateKeyFile: string };
  };
  readonly linear?: SourceAccess & {
    readonly tokenFile: string;
    readonly organizationId: string;
    readonly teamIds: readonly string[];
    /** An open Linear issue with this label may be offered without a command. */
    readonly pickupLabel?: string;
    /** Target GitHub repository per team ID, for Work and offers: one ID, or
     * one chosen by the issue's label. */
    readonly teamRepositories?: Readonly<Record<string, TeamRepositories>>;
  };
  /** One Jira Cloud site, which the Hub only reads. */
  readonly jira?: SourceAccess & {
    readonly tokenFile: string;
    readonly cloudId: string;
    /** Where people open its issues. Nothing is read from this address. */
    readonly site: string;
    readonly projects: readonly JiraProject[];
    /** An open Jira issue with this label may be offered without a command. */
    readonly pickupLabel?: string;
  };
}

/** One configured source, with its kind. */
export type TypedSource =
  | ({ readonly kind: "github" } & NonNullable<SourcesConfig["github"]>)
  | ({ readonly kind: "linear" } & NonNullable<SourcesConfig["linear"]>)
  | ({ readonly kind: "jira" } & NonNullable<SourcesConfig["jira"]>);

/** The sources of one configuration, without what binds them. */
type Sources = Pick<SourcesConfig, "github" | "linear" | "jira">;

/** The configured sources as a list. What the Hub does for every source goes
 * over this list and chooses by kind, so another kind is added here once. */
export const typedSources = ({
  github,
  linear,
  jira,
}: Sources): readonly TypedSource[] => [
  ...(github ? [{ kind: "github", ...github } as const] : []),
  ...(linear ? [{ kind: "linear", ...linear } as const] : []),
  ...(jira ? [{ kind: "jira", ...jira } as const] : []),
];

/** A site as a source instance. Its cloud ID stays when it is renamed. */
export const jiraInstanceId = ({
  cloudId,
}: Pick<NonNullable<SourcesConfig["jira"]>, "cloudId">) => `jira.${cloudId}`;

/** The one address that takes the token of an app for a site. */
export const jiraBase = ({
  cloudId,
}: Pick<NonNullable<SourcesConfig["jira"]>, "cloudId">) =>
  `https://api.atlassian.com/ex/jira/${cloudId}`;

const same = (value: string) => value;

const ACCESS = ["webhookSecretFiles", "callsPerHour"];

function callsPerHourOf(callsPerHour: unknown): number {
  if (
    !Number.isSafeInteger(callsPerHour) ||
    (callsPerHour as number) < 1 ||
    (callsPerHour as number) > MAX_CALLS_PER_HOUR
  )
    fail("Invalid callsPerHour");
  return callsPerHour as number;
}

function access(input: Record<string, unknown>): SourceAccess {
  return {
    webhookSecretFiles: list(
      input.webhookSecretFiles,
      "webhookSecretFiles",
      MAX_WEBHOOK_SECRETS,
      path,
      same,
    ),
    callsPerHour: callsPerHourOf(input.callsPerHour),
  };
}

/** The most logins one repository names. */
const MAX_AUTHORS = 50;
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}(?:\[bot\])?$/;

const author = (value: unknown): string =>
  typeof value === "string" && AUTHOR.test(value)
    ? value
    : fail("Invalid login in takeOverAuthors");

function repository(value: unknown): GithubRepository {
  const { baseBranch, takeOverAuthors, ...fields } = Object(value) as Record<
    string,
    unknown
  >;
  exact(fields, ["owner", "ownerId", "name", "repositoryId"]);
  if (baseBranch !== undefined && typeof baseBranch !== "string")
    fail("Invalid repository baseBranch");
  return {
    owner: forgeName(fields.owner, "repository owner"),
    ownerId: contractId(fields.ownerId, "repository ownerId"),
    name: forgeName(fields.name, "repository name"),
    repositoryId: contractId(fields.repositoryId, "repositoryId"),
    ...(baseBranch === undefined ? {} : { baseBranch }),
    ...(takeOverAuthors === undefined
      ? {}
      : {
          takeOverAuthors: list(
            takeOverAuthors,
            "takeOverAuthors",
            MAX_AUTHORS,
            author,
            (login) => login.toLowerCase(),
          ),
        }),
  };
}

function labelName(value: unknown): string {
  return typeof value === "string" && LABEL.test(value) && value !== HOLD_LABEL
    ? value
    : fail("Invalid pickupLabel");
}

function githubApp(value: unknown) {
  exact(value, ["id", "privateKeyFile"]);
  if (typeof value.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(value.id))
    return fail("Invalid GitHub App id");
  return { id: value.id, privateKeyFile: path(value.privateKeyFile) };
}

function githubOwner(value: unknown): GithubOwner {
  exact(value, ["ownerId", "tokenFile"]);
  return {
    ownerId: contractId(value.ownerId, "owner ownerId"),
    tokenFile: path(value.tokenFile),
  };
}

/** The credential of each owner: one `tokenFile` serves one owner, and
 * `owners` names a file for each. No owner answers for another. */
function githubOwners(
  { tokenFile, owners }: Record<string, unknown>,
  repositories: readonly GithubRepository[],
): readonly GithubOwner[] {
  if ((tokenFile === undefined) === (owners === undefined))
    return fail("The github source names either tokenFile or owners");
  const ownerIds = [...new Set(repositories.map(({ ownerId }) => ownerId))];
  if (owners === undefined) {
    const [ownerId = "", ...more] = ownerIds;
    return more.length === 0
      ? [{ ownerId, tokenFile: path(tokenFile) }]
      : fail("One tokenFile reads one owner's repositories: name owners");
  }
  const named = list(
    owners,
    "owners",
    MAX_OWNERS,
    githubOwner,
    ({ ownerId }) => ownerId,
  );
  // One file would carry one credential for two owners.
  return new Set(named.map(({ tokenFile }) => resolve(tokenFile))).size ===
    named.length
    ? named
    : fail("Two GitHub owners name the same tokenFile");
}

/** The file of the owner's credential. An owner without one is refused, and no
 * other owner's file answers for it. */
export function ownerTokenFile(
  owners: readonly GithubOwner[],
  ownerId: string,
): string {
  return (
    owners.find((owner) => owner.ownerId === ownerId)?.tokenFile ??
    fail(`No token file for GitHub owner ${ownerId}`)
  );
}

/** The file that reads the registry of this owner. */
export const registryTokenFile = (
  { registryTokenFile: shared, github }: SourcesConfig,
  ownerId: string,
): string => shared ?? ownerTokenFile(github?.owners ?? [], ownerId);

function githubSource(value: unknown) {
  const { pickupLabel, app, tokenFile, owners, ...source } = Object(
    value,
  ) as Record<string, unknown>;
  exact(source, [...ACCESS, "repositories"]);
  const repositories = list(
    source.repositories,
    "repositories",
    MAX_SUBJECTS,
    repository,
    ({ repositoryId }) => repositoryId,
  );
  if (
    new Set(
      repositories.map(({ owner, name }) => `${owner}/${name}`.toLowerCase()),
    ).size !== repositories.length
  )
    return fail("Two GitHub repositories share a name");
  if (app !== undefined && repositories.length !== 1)
    return fail("GitHub delivery repair requires one repository");
  const named = githubOwners({ tokenFile, owners }, repositories);
  for (const { ownerId } of repositories) ownerTokenFile(named, ownerId);
  return {
    ...access(source),
    owners: named,
    repositories,
    ...(app === undefined ? {} : { app: githubApp(app) }),
    ...(pickupLabel === undefined
      ? {}
      : { pickupLabel: labelName(pickupLabel) }),
  };
}

/** One team's repository, or its repositories by label. */
function teamMapping(value: unknown): TeamRepositories {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return contractId(value, "repositoryId");
  const { default: fallback, ...rest } = value as Record<string, unknown>;
  exact(rest, ["byLabel"]);
  const { byLabel } = rest;
  if (!byLabel || typeof byLabel !== "object" || Array.isArray(byLabel))
    return fail("Invalid teamRepositories byLabel");
  const labels = Object.entries(byLabel);
  if (labels.length === 0 || labels.length > MAX_REPOSITORY_LABELS)
    return fail("Invalid teamRepositories byLabel");
  return {
    ...(fallback === undefined
      ? {}
      : { default: contractId(fallback, "teamRepositories default") }),
    byLabel: Object.fromEntries(
      labels.map(([label, repoId]) =>
        LABEL.test(label)
          ? [label, contractId(repoId, "teamRepositories byLabel repositoryId")]
          : fail("Invalid teamRepositories byLabel label"),
      ),
    ),
  };
}

function teamRepositoriesOf(
  value: unknown,
  teamIds: readonly string[],
): Readonly<Record<string, TeamRepositories>> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid teamRepositories");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_SUBJECTS)
    return fail("Invalid teamRepositories");
  const mapped: Record<string, TeamRepositories> = {};
  for (const [teamId, repoId] of entries) {
    if (!teamIds.includes(contractId(teamId, "team ID")))
      return fail("teamRepositories names an unconfigured team");
    mapped[teamId] = teamMapping(repoId);
  }
  return mapped;
}

function linearSource(value: unknown) {
  const { webhookSecretFiles, pickupLabel, teamRepositories, ...source } =
    Object(value) as Record<string, unknown>;
  exact(source, ["tokenFile", "callsPerHour", "organizationId", "teamIds"]);
  const teamIds = list(
    source.teamIds,
    "teamIds",
    MAX_SUBJECTS,
    (id) => contractId(id, "team ID"),
    same,
  );
  const organizationId = contractId(source.organizationId, "organizationId");
  if (sourceKindOf(organizationId) !== "linear")
    return fail("organizationId is not the ID of a Linear organization");
  const mapped =
    teamRepositories === undefined
      ? undefined
      : teamRepositoriesOf(teamRepositories, teamIds);
  if (pickupLabel !== undefined && mapped === undefined)
    return fail("Linear pickupLabel requires teamRepositories");
  return {
    webhookSecretFiles:
      webhookSecretFiles === undefined
        ? []
        : list(
            webhookSecretFiles,
            "webhookSecretFiles",
            MAX_WEBHOOK_SECRETS,
            path,
            same,
          ),
    tokenFile: path(source.tokenFile),
    callsPerHour: callsPerHourOf(source.callsPerHour),
    organizationId,
    teamIds,
    ...(pickupLabel === undefined
      ? {}
      : { pickupLabel: labelName(pickupLabel) }),
    ...(mapped === undefined ? {} : { teamRepositories: mapped }),
  };
}

const CLOUD_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const JIRA_SITE = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
const JIRA_PROJECT_ID = /^[1-9]\d{0,18}$/;
const JIRA_PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;

const matching = (value: unknown, form: RegExp, what: string): string =>
  typeof value === "string" && form.test(value)
    ? value
    : fail(`Invalid Jira ${what}`);

function jiraProjects(value: unknown): readonly JiraProject[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid Jira projects");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_SUBJECTS)
    return fail("Invalid Jira projects");
  const projects = entries.map(([projectId, project]) => {
    exact(project, ["key", "repositoryId"]);
    return {
      projectId: matching(projectId, JIRA_PROJECT_ID, "project ID"),
      key: matching(project.key, JIRA_PROJECT_KEY, "project key"),
      repositoryId: contractId(project.repositoryId, "repositoryId"),
    };
  });
  return new Set(projects.map(({ key }) => key)).size === projects.length
    ? projects
    : fail("Two Jira projects have the same key");
}

function jiraSource(value: unknown) {
  const { pickupLabel, ...source } = Object(value) as Record<string, unknown>;
  exact(source, ["tokenFile", "callsPerHour", "cloudId", "site", "projects"]);
  const label = pickupLabel === undefined ? undefined : labelName(pickupLabel);
  // Jira takes no label with a space, so nothing would ever be marked with one.
  if (label !== undefined && /\s/.test(label))
    return fail("Invalid pickupLabel");
  return {
    webhookSecretFiles: [],
    tokenFile: path(source.tokenFile),
    callsPerHour: callsPerHourOf(source.callsPerHour),
    cloudId: matching(source.cloudId, CLOUD_ID, "cloudId"),
    site: matching(source.site, JIRA_SITE, "site"),
    projects: jiraProjects(source.projects),
    ...(label === undefined ? {} : { pickupLabel: label }),
  };
}

function registries(value: unknown): readonly ConfiguredRegistry[] {
  const parsed = parseRegistryConfiguration({ registries: value });
  if (!parsed.ok) return fail("Invalid registries");
  return parsed.value.every(({ location }) => location.forgeId === GITHUB_FORGE)
    ? parsed.value
    : fail("Invalid registry forgeId");
}

function checkpointKey(value: unknown): OwnerCheckpointKey {
  exact(value, ["ownerId", "keyId", "publicKey"]);
  const key = {
    ownerId: contractId(value.ownerId, "checkpoint key ownerId"),
    keyId: value.keyId as string,
    publicKey: value.publicKey as string,
  };
  return checkpointKeysProblem([key]) === null
    ? key
    : fail("Invalid checkpoint key");
}

/** The keys, each of an owner whose registry this configuration reads. */
function checkpointKeys(
  value: unknown,
  ownerIds: readonly string[],
): readonly OwnerCheckpointKey[] {
  if (value === undefined) return [];
  const keys = list(
    value,
    "checkpointKeys",
    MAX_CHECKPOINT_KEYS,
    checkpointKey,
    ({ ownerId, keyId }) => JSON.stringify([ownerId, keyId]),
  );
  return keys.every(({ ownerId }) => ownerIds.includes(ownerId))
    ? keys
    : fail("A checkpoint key names an owner without a registry");
}

function breakerEntry(value: unknown): BreakerEntry {
  exact(value, ["key", "safeCheck"]);
  if (typeof value.key !== "string" || value.key.length === 0)
    return fail("Invalid breaker key");
  if (typeof value.safeCheck !== "boolean")
    return fail("Invalid breaker safeCheck");
  return { key: value.key, safeCheck: value.safeCheck };
}

function breakers(value: unknown): Pick<SourcesConfig, "breakers"> {
  if (value === undefined) return {};
  return {
    breakers: list(
      value,
      "breakers",
      MAX_BREAKERS,
      breakerEntry,
      ({ key }) => key,
    ),
  };
}

/** The registries' own token file. With `owners` in github, each owner's file
 * reads its registry instead. Without a registry there is nothing to read. */
function sharedRegistryFile(
  github: unknown,
  shared: unknown,
  named: readonly ConfiguredRegistry[],
): Pick<SourcesConfig, "registryTokenFile"> {
  const byOwner = Object.hasOwn(Object(github), "owners");
  if (shared !== undefined)
    return byOwner
      ? fail(
          "With github owners, each owner's tokenFile reads its registry: leave out registryTokenFile",
        )
      : { registryTokenFile: path(shared) };
  return byOwner || named.length === 0 ? {} : fail("Missing registryTokenFile");
}

/** The repositories the Linear teams map to are configured ones. */
function checkLinear(config: SourcesConfig): void {
  const knownRepos = new Set(
    (config.github?.repositories ?? []).map(({ repositoryId }) => repositoryId),
  );
  for (const mapping of Object.values(config.linear?.teamRepositories ?? {}))
    for (const repoId of mappedRepositories(mapping))
      if (!knownRepos.has(repoId))
        fail("teamRepositories names an unconfigured repository");
}

/** Each Jira project goes to a configured repository. The Hub keeps the binding
 * of a project itself, and tells it from a Linear team by its ID. */
function checkJira({ github, linear, jira, registries }: SourcesConfig): void {
  if (!jira) return;
  for (const { projectId, repositoryId } of jira.projects) {
    if (!github?.repositories.some((one) => one.repositoryId === repositoryId))
      fail("A Jira project names an unconfigured repository");
    if (linear?.teamIds.includes(projectId))
      fail("A Jira project has the ID of a Linear team");
  }
  const instanceId = jiraInstanceId(jira);
  if (
    registries.some(({ location }) =>
      location.trackerInstanceIds.includes(instanceId),
    )
  )
    fail("A registry cannot hold the bindings of a Jira site");
}

export function readSources(value: unknown): SourcesConfig {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid sources");
  const {
    github,
    linear,
    jira,
    checkpointKeys: keys,
    breakers: declared,
    registryTokenFile: shared,
    registries: listed = [],
    ...rest
  } = value as Record<string, unknown>;
  exact(rest, []);
  if (github === undefined && linear === undefined && jira === undefined)
    return fail("The sources name none of github, linear or jira");
  const named = registries(listed);
  const forge = github === undefined ? undefined : githubSource(github);
  const registryFile = sharedRegistryFile(github, shared, named);
  const config: SourcesConfig = {
    registries: named,
    checkpointKeys: checkpointKeys(keys, [
      ...named.map(({ location }) => location.ownerId),
      ...(forge?.repositories ?? []).map(({ ownerId }) => ownerId),
    ]),
    ...breakers(declared),
    ...registryFile,
    ...(forge === undefined ? {} : { github: forge }),
    ...(linear === undefined ? {} : { linear: linearSource(linear) }),
    ...(jira === undefined ? {} : { jira: jiraSource(jira) }),
  };
  for (const { location } of named) registryTokenFile(config, location.ownerId);
  checkLinear(config);
  checkJira(config);
  return config;
}

function subjectsOf(source: TypedSource): readonly SourceSubject[] {
  switch (source.kind) {
    case "github":
      return source.repositories.map(({ ownerId, repositoryId }) => ({
        kind: "repository",
        forgeId: GITHUB_FORGE,
        ownerId,
        repoId: repositoryId,
      }));
    case "linear":
      return source.teamIds.map((trackerNamespace) => ({
        kind: "tracker",
        trackerInstanceId: source.organizationId,
        trackerNamespace,
      }));
    case "jira":
      return source.projects.map(({ projectId }) => ({
        kind: "tracker",
        trackerInstanceId: jiraInstanceId(source),
        trackerNamespace: projectId,
      }));
  }
}

/** Every source the configuration names, by its stable IDs. */
export const configuredSubjects = (
  config: SourcesConfig,
): readonly SourceSubject[] => typedSources(config).flatMap(subjectsOf);

export const targetOf = ({
  ownerId,
  repositoryId,
}: Pick<GithubRepository, "ownerId" | "repositoryId">): TargetRepository => ({
  forgeId: GITHUB_FORGE,
  ownerId,
  repoId: repositoryId,
});

/** Where the issues of a Linear team or a Jira project go. */
export const namespaceMapping = (
  { linear, jira }: Sources,
  namespace: string,
): TeamRepositories | undefined =>
  linear?.teamRepositories?.[namespace] ??
  jira?.projects.find(({ projectId }) => projectId === namespace)?.repositoryId;

/** The configured repositories that a Linear team or a Jira project maps to:
 * the default first, then by label. */
export const teamTargets = (
  sources: Sources,
  teamId: string,
): readonly GithubRepository[] =>
  mappedRepositories(namespaceMapping(sources, teamId)).flatMap(
    (id) =>
      sources.github?.repositories.find(
        ({ repositoryId }) => repositoryId === id,
      ) ?? [],
  );

/** The target repositories of a mapped tracker subject: undefined when it is
 * not mapped. Its binding has to name at least one of them. */
export function targetRepositoriesOf(
  config: SourcesConfig,
  subject: SourceSubject,
): readonly TargetRepository[] | undefined {
  if (subject.kind !== "tracker") return undefined;
  const targets = teamTargets(config, subject.trackerNamespace).map(targetOf);
  return targets.length > 0 ? targets : undefined;
}

/** Whether the operator named a registry that holds this source's binding. */
export const inNamedRegistry = (
  config: SourcesConfig,
  subject: SourceSubject,
): boolean => namedRegistryId(config, subject) !== undefined;

/** The one name of the registry that the operator named for this source. */
export function namedRegistryId(
  { registries }: SourcesConfig,
  subject: SourceSubject,
): string | undefined {
  const named = registries.find(({ location }) =>
    subject.kind === "repository"
      ? location.forgeId === subject.forgeId &&
        location.ownerId === subject.ownerId
      : location.trackerInstanceIds.includes(subject.trackerInstanceId),
  );
  return (
    named &&
    `${named.location.forgeId}/${named.repositoryId}@${named.location.branch}`
  );
}

/** The IDs of the repositories and teams that a named registry binds. */
export const registrySources = (
  config: SourcesConfig | undefined,
): readonly string[] =>
  (config ? configuredSubjects(config) : []).flatMap((subject) =>
    config && inNamedRegistry(config, subject) ? [subjectId(subject)] : [],
  );

/** The repositories whose pull requests the dashboard can merge. */
export const mergeRepositories = (config: SourcesConfig | undefined) =>
  (config?.github?.repositories ?? []).map(
    ({ repositoryId, ownerId, owner, name }) => ({
      repositoryId,
      repoId: `${owner}/${name}`.toLowerCase(),
      inRegistry: !!config?.registries.some(
        ({ location }) => location.ownerId === ownerId,
      ),
      ...(config?.jira
        ? { issueSites: { [jiraInstanceId(config.jira)]: config.jira.site } }
        : {}),
    }),
  );

/** The repositories the Hub reads itself, as a connector's grant names them. */
export const readRepositories = (
  config: SourcesConfig | undefined,
): readonly ConnectorRepository[] =>
  (config?.github?.repositories ?? []).map(({ owner, name, repositoryId }) => ({
    sourceInstanceId: GITHUB_FORGE,
    repositoryId,
    name: `${owner}/${name}`,
    formerNames: [],
  }));

export interface SourceSecrets {
  readonly github: readonly string[];
  readonly linear: readonly string[];
  readonly githubAppToken?: (nowMs: number) => string;
}

/** A credential as its file holds it now, also when it has ended. */
const storedToken = (file: string, mode?: number): StoredToken =>
  parseToken(readSecretFile(file, mode)) ?? fail("Invalid source token");

const activeToken = (stored: StoredToken): string | undefined =>
  endsWithin(stored, LAST_USE_MS) ? undefined : stored.token;

/** The token of a file, or undefined while it waits to be renewed. */
export function readToken(file: string, mode?: number): string | undefined {
  return activeToken(storedToken(file, mode));
}

type CachedToken =
  | {
      readonly stamp: SecretFileStamp;
      readonly ok: true;
      readonly stored: StoredToken;
    }
  | {
      readonly stamp: SecretFileStamp;
      readonly ok: false;
      readonly error: Refusal;
    };

function fileStampOf(file: string): SecretFileStamp | undefined {
  const stat: BigIntStats = statSync(file, { bigint: true });
  return stat.isFile() ? secretFileStamp(stat) : undefined;
}

function unwrapCached(entry: CachedToken): string | undefined {
  if (!entry.ok) throw entry.error;
  return activeToken(entry.stored);
}

/** Reads a token file again only when its file metadata changes, while still
 * noticing a token's expiry on every call. */
function createTokenReader(
  file: string,
  mode?: number,
): () => string | undefined {
  let cached: CachedToken | undefined;
  return () => {
    let currentStamp: SecretFileStamp | undefined;
    try {
      currentStamp = fileStampOf(file);
    } catch (error) {
      cached = undefined;
      throw error;
    }
    if (
      cached &&
      currentStamp &&
      sameSecretFileStamp(cached.stamp, currentStamp)
    )
      return unwrapCached(cached);
    cached = undefined;
    try {
      const { text, stamp } = readSecretFileWithStamp(file, mode);
      const stored = parseToken(text) ?? fail("Invalid source token");
      cached = { stamp, ok: true, stored };
      return activeToken(stored);
    } catch (error) {
      if (currentStamp && error instanceof Refusal)
        cached = { stamp: currentStamp, ok: false, error };
      throw error;
    }
  };
}

/** The token that a tracker's file holds now, read again when it changes. */
export function trackerTokenReader(
  tokenFile: string,
  onDefect: (defect: IntakeDefect) => void,
  allowMissing = false,
): () => string | undefined {
  const read = createTokenReader(tokenFile, 0o600);
  let reportedFault: string | undefined;
  return () => {
    try {
      const token = read();
      reportedFault = undefined;
      return token;
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
        reportedFault = undefined;
        return undefined;
      }
      const cause = faultKind(error);
      if (cause !== reportedFault) {
        reportedFault = cause;
        onDefect({ stage: "read", partition: "work", cause });
      }
      return undefined;
    }
  };
}

function webhookSecret(file: string): string {
  const { token: secret } = storedToken(file);
  return secret.length >= MIN_SECRET_LENGTH
    ? secret
    : fail("Invalid webhook secret");
}

/** Mint the short-lived App credential, separate from the repository token. */
function appToken({
  id,
  privateKeyFile,
}: NonNullable<NonNullable<SourcesConfig["github"]>["app"]>) {
  const key = createPrivateKey(readSecretFile(privateKeyFile));
  if (key.asymmetricKeyType !== "rsa")
    return fail("Invalid GitHub App private key");
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT" });
  return (nowMs: number) => {
    const now = Math.floor(nowMs / 1000);
    const input = `${header}.${encode({ iss: id, iat: now - 60, exp: now + 540 })}`;
    return `${input}.${sign("sha256", Buffer.from(input), key).toString("base64url")}`;
  };
}

/** Check a token file that can still be missing: the other sources do not wait
 * for it. */
function laterToken(file: string): void {
  try {
    storedToken(file, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Read the webhook secrets, and prove that every token that has to be there
 * can be read. */
export function readSourceSecrets(config: SourcesConfig): SourceSecrets {
  const { github, linear, jira, registryTokenFile: shared } = config;
  if (shared !== undefined) storedToken(shared);
  if (linear) storedToken(linear.tokenFile, 0o600);
  if (jira) laterToken(jira.tokenFile);
  // A link or a copy would give one owner's credential to another as well.
  const owners = (github?.owners ?? []).map(
    ({ tokenFile }) => storedToken(tokenFile).token,
  );
  if (new Set(owners).size !== owners.length)
    fail("Two GitHub owners have the same token");
  return {
    ...(github?.app === undefined
      ? {}
      : { githubAppToken: appToken(github.app) }),
    github: (github?.webhookSecretFiles ?? []).map(webhookSecret),
    linear: (linear?.webhookSecretFiles ?? []).map(webhookSecret),
  };
}
