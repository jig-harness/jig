// Scope: the `connectors` part of the configuration file: the repositories an
// enrolled connector may report about, and the keys of providers that sign
// whole inventories. A problem names the field, never its value.
import { createPublicKey, type KeyObject } from "node:crypto";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { ConnectorRepository } from "../identity/connector-grant.ts";
import { repoPartition } from "../storage/records.ts";
import { contractId, exact, fail, forgeName, list } from "./fields.ts";
import { GITHUB_FORGE } from "./sources-config.ts";

const MAX_REPOSITORIES = 500;
const MAX_FORMER_NAMES = 20;
const MAX_SNAPSHOT_KEYS = 50;
/** A raw Ed25519 public key in base64url. */
const ED25519_KEY = /^[A-Za-z0-9_-]{43}$/;

interface SnapshotKey {
  readonly providerId: string;
  readonly sourceInstanceId: string;
  readonly publicKey: KeyObject;
}

export interface ConnectorsConfig {
  readonly repositories: readonly ConnectorRepository[];
  readonly snapshotKeys: readonly SnapshotKey[];
}

function repositoryName(value: unknown): string {
  const [owner, name, ...rest] =
    typeof value === "string" ? value.split("/") : [];
  if (rest.length > 0) fail("Invalid connector repository name");
  return `${forgeName(owner, "connector repository owner")}/${forgeName(name, "connector repository name")}`;
}

function repository(value: unknown): ConnectorRepository {
  if (!value || typeof value !== "object")
    return fail("Invalid connector repository");
  const { formerNames, ...named } = value as Record<string, unknown>;
  exact(named, ["sourceInstanceId", "repositoryId", "name"]);
  return {
    sourceInstanceId: contractId(
      named.sourceInstanceId,
      "connector sourceInstanceId",
    ),
    repositoryId: contractId(named.repositoryId, "connector repositoryId"),
    name: repositoryName(named.name),
    formerNames:
      formerNames === undefined
        ? []
        : list(
            formerNames,
            "formerNames",
            MAX_FORMER_NAMES,
            repositoryName,
            (name) => name,
          ),
  };
}

function snapshotKey(value: unknown): SnapshotKey {
  exact(value, ["providerId", "sourceInstanceId", "publicKey"]);
  const { publicKey } = value;
  if (typeof publicKey !== "string" || !ED25519_KEY.test(publicKey))
    return fail("Invalid snapshot key");
  return {
    providerId: contractId(value.providerId, "snapshot providerId"),
    sourceInstanceId: contractId(
      value.sourceInstanceId,
      "snapshot sourceInstanceId",
    ),
    publicKey: createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: publicKey },
      format: "jwk",
    }),
  };
}

/** Every ID, and every name with the former ones, stands for one repository of
 * its forge, so two grants cannot name one repository differently. */
function checkIdentities(repositories: readonly ConnectorRepository[]): void {
  const ids = repositories.map(({ sourceInstanceId, repositoryId }) =>
    JSON.stringify([sourceInstanceId, repositoryId]),
  );
  const names = repositories.flatMap(
    ({ sourceInstanceId, name, formerNames }) =>
      [name, ...formerNames].map((one) =>
        JSON.stringify([sourceInstanceId, one]),
      ),
  );
  if (new Set(ids).size !== ids.length || new Set(names).size !== names.length)
    fail("A connector repository is listed twice");
}

/** Read the part. `known` are the repositories the Hub reads itself. */
export function readConnectors(
  value: unknown,
  known: readonly ConnectorRepository[],
): ConnectorsConfig {
  if (value === undefined) return { repositories: known, snapshotKeys: [] };
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid connectors");
  const { repositories, snapshotKeys, ...rest } = value as Record<
    string,
    unknown
  >;
  exact(rest, []);
  const all = [
    ...known,
    ...(repositories === undefined
      ? []
      : list(
          repositories,
          "connector repositories",
          MAX_REPOSITORIES,
          repository,
          ({ sourceInstanceId, repositoryId }) =>
            JSON.stringify([sourceInstanceId, repositoryId]),
        )),
  ];
  checkIdentities(all);
  return {
    repositories: all,
    snapshotKeys:
      snapshotKeys === undefined
        ? []
        : list(
            snapshotKeys,
            "snapshotKeys",
            MAX_SNAPSHOT_KEYS,
            snapshotKey,
            ({ providerId, sourceInstanceId }) =>
              JSON.stringify([providerId, sourceInstanceId]),
          ),
  };
}

/** Pulls use their forge partition. Only native sources assign tracker work to
 * these repository IDs. Connector repositories whose viewer grant name collides
 * (ignoring case) with another binding are omitted from viewer work reads. */
export function viewerRepositories(
  { repositories }: ConnectorsConfig,
  native: readonly BoundRepository[],
): readonly BoundRepository[] {
  const nativePartitions = new Set(
    native.map(
      ({ repositoryId, workPartition }) =>
        workPartition ?? repoPartition(GITHUB_FORGE, repositoryId),
    ),
  );
  const nameCounts = new Map<string, number>();
  for (const { name } of repositories) {
    const repoId = name.toLowerCase();
    nameCounts.set(repoId, (nameCounts.get(repoId) ?? 0) + 1);
  }
  return repositories.flatMap(({ sourceInstanceId, repositoryId, name }) => {
    const repoId = name.toLowerCase();
    const workPartition = repoPartition(sourceInstanceId, repositoryId);
    const trackerWork = nativePartitions.has(workPartition);
    if (!trackerWork && (nameCounts.get(repoId) ?? 0) > 1) return [];
    return [{ repositoryId, repoId, workPartition, trackerWork }];
  });
}

/** The pinned key of one provider for one source. */
export const snapshotKeyOf =
  ({ snapshotKeys }: ConnectorsConfig) =>
  (providerId: string, sourceInstanceId: string): KeyObject | undefined =>
    snapshotKeys.find(
      (key) =>
        key.providerId === providerId &&
        key.sourceInstanceId === sourceInstanceId,
    )?.publicKey;
