// Scope: the `sources` part of the configuration file: which repositories and
// teams the Hub reads, the registries that bind them, and the files that hold
// each source's secrets. A problem names the field, never its value.
import {
  type ConfiguredRegistry,
  parseRegistryConfiguration,
} from "../adapters/source-bindings/registry-configuration.ts";
import {
  type CheckpointPublicKey,
  checkpointKeysProblem,
} from "../core/source-bindings/signing.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import type { GithubRepository } from "../intake/github-reader.ts";
import { ConfigurationError, exact, path } from "./fields.ts";
import { HOLD_LABEL } from "./issue-offers.ts";
import { readSecretFile } from "./secret-file.ts";

/** The one forge a registry and a repository can be on. */
export const GITHUB_FORGE = "github.com";

/** A stable ID as the contract carries it: at most 128 characters. */
const CONTRACT_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** A label as the Hub stores it: one line without spaces around it. */
const LABEL = /^(?=.{1,64}$)[^\s\p{Cc}](?:[^\p{Cc}]*[^\s\p{Cc}])?$/u;
const FORGE_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
/** Every source adds to the time a verified binding is reused. */
const MAX_SUBJECTS = 50;
const MAX_CHECKPOINT_KEYS = 50;
const MAX_CALLS_PER_HOUR = 100_000;
/** The old and the new one, while a source changes over. */
const MAX_WEBHOOK_SECRETS = 2;
const MIN_SECRET_LENGTH = 16;
const PRINTABLE = /^[\x21-\x7e]{1,4096}$/;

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
  };
  readonly linear?: SourceAccess & {
    readonly organizationId: string;
    readonly teamIds: readonly string[];
  };
}

function fail(problem: string): never {
  throw new ConfigurationError(problem);
}

function contractId(value: unknown, field: string): string {
  return typeof value === "string" && CONTRACT_ID.test(value)
    ? value
    : fail(`Invalid ${field}`);
}

function forgeName(value: unknown, field: string): string {
  return typeof value === "string" && FORGE_NAME.test(value)
    ? value
    : fail(`Invalid ${field}`);
}

/** A list of `1..most` members, no two of which `identify` names alike. */
function list<Item>(
  value: unknown,
  field: string,
  most: number,
  read: (item: unknown) => Item,
  identify: (item: Item) => string,
): readonly Item[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > most)
    return fail(`Invalid ${field}`);
  const items = value.map(read);
  if (new Set(items.map(identify)).size !== items.length)
    return fail(`Repeated entry in ${field}`);
  return items;
}

const same = (value: string) => value;

const ACCESS = ["webhookSecretFiles", "tokenFile", "callsPerHour"];

function access(input: Record<string, unknown>): SourceAccess {
  const { callsPerHour } = input;
  if (
    !Number.isSafeInteger(callsPerHour) ||
    (callsPerHour as number) < 1 ||
    (callsPerHour as number) > MAX_CALLS_PER_HOUR
  )
    fail("Invalid callsPerHour");
  return {
    webhookSecretFiles: list(
      input.webhookSecretFiles,
      "webhookSecretFiles",
      MAX_WEBHOOK_SECRETS,
      path,
      same,
    ),
    tokenFile: path(input.tokenFile),
    callsPerHour: callsPerHour as number,
  };
}

function repository(value: unknown): GithubRepository {
  exact(value, ["owner", "ownerId", "name", "repositoryId"]);
  return {
    owner: forgeName(value.owner, "repository owner"),
    ownerId: contractId(value.ownerId, "repository ownerId"),
    name: forgeName(value.name, "repository name"),
    repositoryId: contractId(value.repositoryId, "repositoryId"),
  };
}

function labelName(value: unknown): string {
  return typeof value === "string" && LABEL.test(value) && value !== HOLD_LABEL
    ? value
    : fail("Invalid pickupLabel");
}

function githubSource(value: unknown) {
  const { pickupLabel, ...source } = Object(value) as Record<string, unknown>;
  exact(source, [...ACCESS, "repositories"]);
  const repositories = list(
    source.repositories,
    "repositories",
    MAX_SUBJECTS,
    repository,
    ({ repositoryId }) => repositoryId,
  );
  return {
    ...access(source),
    repositories,
    ...(pickupLabel === undefined
      ? {}
      : { pickupLabel: labelName(pickupLabel) }),
  };
}

function linearSource(value: unknown) {
  exact(value, [...ACCESS, "organizationId", "teamIds"]);
  return {
    ...access(value),
    organizationId: contractId(value.organizationId, "organizationId"),
    teamIds: list(
      value.teamIds,
      "teamIds",
      MAX_SUBJECTS,
      (id) => contractId(id, "team ID"),
      same,
    ),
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

export interface SourceSecrets {
  readonly github: readonly string[];
  readonly linear: readonly string[];
}

/** A credential as its file holds it now. */
export function readToken(file: string): string {
  const token = readSecretFile(file).trim();
  return PRINTABLE.test(token) ? token : fail("Invalid source token");
}

function webhookSecret(file: string): string {
  const secret = readToken(file);
  return secret.length >= MIN_SECRET_LENGTH
    ? secret
    : fail("Invalid webhook secret");
}

/** Read the webhook secrets, and prove that every token can be read. */
export function readSourceSecrets(config: SourcesConfig): SourceSecrets {
  const { github, linear, registryTokenFile } = config;
  for (const file of [
    registryTokenFile,
    ...[github, linear].flatMap((source) => source?.tokenFile ?? []),
  ])
    readToken(file);
  return {
    github: (github?.webhookSecretFiles ?? []).map(webhookSecret),
    linear: (linear?.webhookSecretFiles ?? []).map(webhookSecret),
  };
}
