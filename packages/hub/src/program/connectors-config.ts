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
            (name) => name.toLowerCase(),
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
        JSON.stringify([sourceInstanceId, one.toLowerCase()]),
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
  if (value === undefined) {
    checkIdentities(known);
    return { repositories: known, snapshotKeys: [] };
  }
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

/** Native repositories for viewer reads that only cover the Hub's own
 * repositories. Entries whose case-insensitive grant name collides with another
 * native binding are omitted so one grant never authorizes two repositories. */
export function nativeViewerRepositories(
  native: readonly BoundRepository[],
): readonly BoundRepository[] {
  const counts = new Map<string, number>();
  for (const { repoId } of native) {
    const name = repoId.toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return native.flatMap((repo) => {
    const repoId = repo.repoId.toLowerCase();
    if ((counts.get(repoId) ?? 0) > 1) return [];
    return [
      {
        ...repo,
        repoId,
        workPartition:
          repo.workPartition ?? repoPartition(GITHUB_FORGE, repo.repositoryId),
        trackerWork: repo.trackerWork ?? true,
      },
    ];
  });
}

/** Pulls use their forge partition. Only native sources assign tracker work to
 * these repository IDs. Bindings whose viewer grant name collides (ignoring
 * case) are omitted from viewer work reads, except an unambiguous native
 * binding when only connectors collide with it. */
export function viewerRepositories(
  { repositories }: ConnectorsConfig,
  native: readonly BoundRepository[],
): readonly BoundRepository[] {
  const nativeNameCounts = new Map<string, number>();
  const nativePartitions = new Set<string>();
  // The sites are the Hub's, so every native binding names the same.
  const issueSites = native[0]?.issueSites;
  for (const { repositoryId, repoId, workPartition } of native) {
    const name = repoId.toLowerCase();
    nativeNameCounts.set(name, (nativeNameCounts.get(name) ?? 0) + 1);
    nativePartitions.add(
      workPartition ?? repoPartition(GITHUB_FORGE, repositoryId),
    );
  }
  const nameCounts = new Map<string, number>();
  for (const { name } of repositories) {
    const repoId = name.toLowerCase();
    nameCounts.set(repoId, (nameCounts.get(repoId) ?? 0) + 1);
  }
  return repositories.flatMap(({ sourceInstanceId, repositoryId, name }) => {
    const repoId = name.toLowerCase();
    const workPartition = repoPartition(sourceInstanceId, repositoryId);
    const trackerWork = nativePartitions.has(workPartition);
    if (
      trackerWork
        ? (nativeNameCounts.get(repoId) ?? 0) > 1
        : (nameCounts.get(repoId) ?? 0) > 1 || nativeNameCounts.has(repoId)
    )
      return [];
    return [
      {
        repositoryId,
        repoId,
        workPartition,
        trackerWork,
        ...(trackerWork && issueSites ? { issueSites } : {}),
      },
    ];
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
