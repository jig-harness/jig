// Scope: the `sources` part of the configuration file: which repositories and
// teams the Hub reads, the registries that bind them, and the files that hold
// each source's secrets. A problem names the field, never its value.
import { createPrivateKey, sign } from "node:crypto";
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
import type { GithubRepository } from "../intake/github-reader.ts";
import {
  endsWithin,
  LAST_USE_MS,
  parseToken,
  type StoredToken,
} from "@jig/protocol/token-file";
import { contractId, exact, fail, forgeName, list, path } from "./fields.ts";
import { HOLD_LABEL } from "./issue-offers.ts";
import { readSecretFile } from "./secret-file.ts";

/** The one forge a registry and a repository can be on. */
export const GITHUB_FORGE = "github.com";

/** A label as the Hub stores it: one line without spaces around it. */
const LABEL = /^(?=.{1,64}$)[^\s\p{Cc}](?:[^\p{Cc}]*[^\s\p{Cc}])?$/u;
/** Every source adds to the time a verified binding is reused. */
const MAX_SUBJECTS = 50;
const MAX_CHECKPOINT_KEYS = 50;
const MAX_CALLS_PER_HOUR = 100_000;
/** The old and the new one, while a source changes over. */
const MAX_WEBHOOK_SECRETS = 2;
const MIN_SECRET_LENGTH = 16;

interface SourceAccess {
  readonly webhookSecretFiles: readonly string[];
  readonly tokenFile: string;
  readonly callsPerHour: number;
}

/** A key that may sign the checkpoints of one owner's registry. */
export interface OwnerCheckpointKey extends Readonly<CheckpointPublicKey> {
  readonly ownerId: string;
}

export interface SourcesConfig {
  readonly registries: readonly ConfiguredRegistry[];
  readonly checkpointKeys: readonly OwnerCheckpointKey[];
  readonly registryTokenFile: string;
  readonly github?: SourceAccess & {
    readonly repositories: readonly GithubRepository[];
    /** An open issue with this label may be offered without a command. */
    readonly pickupLabel?: string;
    readonly app?: { readonly id: string; readonly privateKeyFile: string };
  };
  readonly linear?: {
    readonly webhookSecretFiles: readonly string[];
    readonly tokenFile: string;
    readonly callsPerHour: number;
    readonly organizationId: string;
    readonly teamIds: readonly string[];
    /** An open Linear issue with this label may be offered without a command. */
    readonly pickupLabel?: string;
    /** Target GitHub repository ID per team ID, for Work and offers. */
    readonly teamRepositories?: Readonly<Record<string, string>>;
  };
}

const same = (value: string) => value;

const ACCESS = ["webhookSecretFiles", "tokenFile", "callsPerHour"];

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
    tokenFile: path(input.tokenFile),
    callsPerHour: callsPerHourOf(input.callsPerHour),
  };
}

function repository(value: unknown): GithubRepository {
  const { baseBranch, ...fields } = Object(value) as Record<string, unknown>;
  exact(fields, ["owner", "ownerId", "name", "repositoryId"]);
  if (baseBranch !== undefined && typeof baseBranch !== "string")
    fail("Invalid repository baseBranch");
  return {
    owner: forgeName(fields.owner, "repository owner"),
    ownerId: contractId(fields.ownerId, "repository ownerId"),
    name: forgeName(fields.name, "repository name"),
    repositoryId: contractId(fields.repositoryId, "repositoryId"),
    ...(baseBranch === undefined ? {} : { baseBranch }),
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

function githubSource(value: unknown) {
  const { pickupLabel, app, ...source } = Object(value) as Record<
    string,
    unknown
  >;
  exact(source, [...ACCESS, "repositories"]);
  const repositories = list(
    source.repositories,
    "repositories",
    MAX_SUBJECTS,
    repository,
    ({ repositoryId }) => repositoryId,
  );
  if (app !== undefined && repositories.length !== 1)
    return fail("GitHub delivery repair requires one repository");
  return {
    ...access(source),
    repositories,
    ...(app === undefined ? {} : { app: githubApp(app) }),
    ...(pickupLabel === undefined
      ? {}
      : { pickupLabel: labelName(pickupLabel) }),
  };
}

function teamRepositoriesOf(
  value: unknown,
  teamIds: readonly string[],
): Readonly<Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid teamRepositories");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_SUBJECTS)
    return fail("Invalid teamRepositories");
  const mapped: Record<string, string> = {};
  for (const [teamId, repoId] of entries) {
    if (!teamIds.includes(contractId(teamId, "team ID")))
      return fail("teamRepositories names an unconfigured team");
    mapped[teamId] = contractId(repoId, "repositoryId");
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
    organizationId: contractId(source.organizationId, "organizationId"),
    teamIds,
    ...(pickupLabel === undefined
      ? {}
      : { pickupLabel: labelName(pickupLabel) }),
    ...(mapped === undefined ? {} : { teamRepositories: mapped }),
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

export function readSources(value: unknown): SourcesConfig {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid sources");
  const {
    github,
    linear,
    checkpointKeys: keys,
    ...shared
  } = value as Record<string, unknown>;
  exact(shared, ["registries", "registryTokenFile"]);
  if (github === undefined && linear === undefined)
    return fail("The sources name neither github nor linear");
  const named = registries(shared.registries);
  const forge = github === undefined ? undefined : githubSource(github);
  const config: SourcesConfig = {
    registries: named,
    checkpointKeys: checkpointKeys(keys, [
      ...named.map(({ location }) => location.ownerId),
      ...(forge?.repositories ?? []).map(({ ownerId }) => ownerId),
    ]),
    registryTokenFile: path(shared.registryTokenFile),
    ...(forge === undefined ? {} : { github: forge }),
    ...(linear === undefined ? {} : { linear: linearSource(linear) }),
  };
  const organization = config.linear?.organizationId;
  // The convention says nothing about a tracker, so its registry is named.
  if (
    organization !== undefined &&
    !config.registries.some(({ location }) =>
      location.trackerInstanceIds.includes(organization),
    )
  )
    return fail("No registry holds the Linear organization");
  const knownRepos = new Set(
    (config.github?.repositories ?? []).map(({ repositoryId }) => repositoryId),
  );
  for (const repoId of Object.values(config.linear?.teamRepositories ?? {})) {
    if (!knownRepos.has(repoId))
      return fail("teamRepositories names an unconfigured repository");
  }
  return config;
}

/** Every source the configuration names, by its stable IDs. */
export function configuredSubjects({
  github,
  linear,
}: SourcesConfig): readonly SourceSubject[] {
  return [
    ...(github?.repositories ?? []).map(
      ({ ownerId, repositoryId }) =>
        ({
          kind: "repository",
          forgeId: GITHUB_FORGE,
          ownerId,
          repoId: repositoryId,
        }) as const,
    ),
    ...(linear?.teamIds ?? []).map(
      (trackerNamespace) =>
        ({
          kind: "tracker",
          trackerInstanceId: linear?.organizationId ?? "",
          trackerNamespace,
        }) as const,
    ),
  ];
}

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

/** The token of a file, or undefined while it waits to be renewed. */
export function readToken(file: string, mode?: number): string | undefined {
  const stored = storedToken(file, mode);
  return endsWithin(stored, LAST_USE_MS) ? undefined : stored.token;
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

/** Read the webhook secrets, and prove that every token can be read. */
export function readSourceSecrets(config: SourcesConfig): SourceSecrets {
  const { github, linear, registryTokenFile } = config;
  storedToken(registryTokenFile);
  if (github) storedToken(github.tokenFile);
  if (linear) storedToken(linear.tokenFile, 0o600);
  return {
    ...(github?.app === undefined
      ? {}
      : { githubAppToken: appToken(github.app) }),
    github: (github?.webhookSecretFiles ?? []).map(webhookSecret),
    linear: (linear?.webhookSecretFiles ?? []).map(webhookSecret),
  };
}
