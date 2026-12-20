import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCoordinatorPort,
} from "../../packages/hub/src/recovery-log/port.ts";
import { compareBytes } from "../../packages/hub/src/storage/connection.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  accepted,
  grant,
  instance,
  observation,
  trusted,
  unchanged,
} from "./hub-storage-fixture.ts";

/** One independent log holding the `directory` and `work` heads of the fixture
 * instance, with owner access for what the Hub's own role may not write. */
export interface PartitionLog {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  insertHead(instanceId: string, partition: string): Promise<void>;
}

export const added = [
  storage.hostPartition(grant.subject),
  storage.repoPartition("forge", "repository"),
  storage.trackerPartition(observation.sourceInstanceId),
] as const;
const [hostP, repoP, trackerP] = added;
const bootstrap = ["directory", "work"];
const empty = { ok: true, value: { entries: [] } };

export function provisionedHub(dir: string) {
  const config = { databasePath: join(dir, "hub.sqlite"), instance };
  provision(config);
  return config;
}

async function fence({ coordinator }: PartitionLog) {
  const current = await coordinator.readCoordinator(instance.instanceId);
  if (!current.ok) assert.fail(current.code);
  return current.value;
}

export async function recover(
  config: storage.ListenerStorageConfig,
  store: PartitionLog,
  reason: "reconcile" | "restore" = "reconcile",
  log = store.log,
) {
  return storage.recoverHubStorage(config, {
    log,
    coordinator: store.coordinator,
    expectedFence: await fence(store),
    reason,
    now: () => 220,
  });
}

export async function opened(...input: Parameters<typeof recover>) {
  const result = await recover(...input);
  if (!result.ok) assert.fail(result.code);
  return result.value;
}

function rows(databasePath: string, query: string) {
  using db = new Database(databasePath, { readonly: true });
  return db.query(query).all();
}

/** The partitions each store holds, which must be the same list. */
export async function expectPartitions(
  config: storage.ListenerStorageConfig,
  store: PartitionLog,
  extra: readonly string[],
) {
  const expected = [...bootstrap, ...extra].sort(compareBytes);
  const local = rows(config.databasePath, "SELECT p FROM partition_head");
  expect(
    (local as { p: string }[]).map(({ p }) => p).sort(compareBytes),
  ).toEqual(expected);
  const anchored = await store.log.readPartitions(await fence(store));
  if (!anchored.ok) assert.fail(anchored.code);
  expect([...anchored.value].sort(compareBytes)).toEqual(expected);
}

async function decide(hub: storage.RecoveredHubStorage) {
  expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
  for (const destination of grant.destinations) {
    const { subject, revision } = grant;
    const propagation = { subject, revision, destination };
    expect(await hub.applyDirectoryGrant(propagation)).toEqual(accepted);
    expect(await hub.confirmDirectoryGrant(propagation, 110)).toEqual(accepted);
  }
  expect(
    await hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation,
    }),
  ).toEqual(accepted);
  expect(await hub.recordSourceObservation(ci)).toEqual(accepted);
}

const ci = {
  ...trusted,
  kind: "ci",
  repositoryId: "repository",
  observation: {
    sourceInstanceId: "forge",
    repo: "owner/repository",
    provider: "github-actions",
    runId: "run",
    runAttempt: 1,
    checkName: "gates",
    headSha: "a".repeat(40),
    sourceRevision: 1,
    observedAtMs: 100,
    status: "passed",
  },
} as const;

type Case = (dir: string, store: PartitionLog) => Promise<void>;

/** Every case holds for each independent log the Hub supports. */
export const partitionCases: Readonly<Record<string, Case>> = {
  async "adds each kind of partition once and confirms decisions in it"(
    dir,
    store,
  ) {
    const config = provisionedHub(dir);
    using hub = await opened(config, store);
    const missing = { ok: false, code: "missing-partition" } as const;
    expect(await hub.recordDirectoryGrant(grant)).toEqual(missing);
    expect(await hub.recordSourceObservation(ci)).toEqual(missing);
    // Two callers may enrol the same host at once.
    expect(
      await Promise.all([hub.addPartition(hostP), hub.addPartition(hostP)]),
    ).toEqual([accepted, unchanged]);
    expect(await hub.addPartition(repoP)).toEqual(accepted);
    expect(await hub.addPartition(trackerP)).toEqual(accepted);
    await decide(hub);
    for (const partition of added) {
      expect(await hub.addPartition(partition)).toEqual(unchanged);
      expect(hub.partitionHead(partition)?.sequence).toBe(1);
    }
    for (const partition of [...bootstrap, "host:", "unknown:key", "host:\0"])
      await expect(hub.addPartition(partition)).rejects.toMatchObject({
        code: "invalid-input",
      });
    await expectPartitions(config, store, added);
    using restarted = await opened(config, store);
    expect(restarted.partitionHead(hostP)?.sequence).toBe(1);
  },

  async "finishes an addition whose log reply was lost"(dir, store) {
    const config = provisionedHub(dir);
    for (const [index, reached] of [false, true].entries()) {
      const partition = storage.hostPartition(`host-${index}`);
      const log: HostedRecoveryLog = {
        ...store.log,
        async addPartition(...input) {
          if (reached) await store.log.addPartition(...input);
          return { ok: false, code: "unavailable" };
        },
      };
      const paused = { ok: false, code: "recovery-paused" } as const;
      using stopped = await opened(config, store, "reconcile", log);
      expect(await stopped.addPartition(partition)).toEqual(paused);
      expect(await stopped.addPartition(partition)).toEqual(paused);
      expect(stopped.partitionHead(partition)).toBeUndefined();
      // Nothing else is decided or signed until a recovery settles the reply.
      expect(await stopped.recordDirectoryGrant(grant)).toEqual(paused);
      expect(await stopped.sign(() => "signed")).toMatchObject({ ok: false });
      using hub = await opened(config, store);
      expect(await hub.addPartition(partition)).toEqual(
        reached ? unchanged : accepted,
      );
    }
    await expectPartitions(config, store, ["host:host-0", "host:host-1"]);
  },

  async "restores a backup that predates its partitions"(dir, store) {
    const config = provisionedHub(dir);
    const backup = { ...config, databasePath: join(dir, "backup.sqlite") };
    const copy = () => {
      rmSync(backup.databasePath, { force: true });
      using db = new Database(config.databasePath);
      db.query("VACUUM INTO ?").run(backup.databasePath);
    };
    copy();
    const unused = storage.hostPartition("unused");
    const epoch = (await fence(store)).recoveryEpoch;
    {
      using hub = await opened(config, store);
      for (const partition of [...added, unused])
        expect(await hub.addPartition(partition)).toEqual(accepted);
      await decide(hub);
    }
    // A coordinator stops at its first unconfirmed write, so only an older
    // copy can miss more than one.
    expect(await recover(backup, store)).toEqual({
      ok: false,
      code: "restore-required",
    });
    expect(
      rows(backup.databasePath, "SELECT p FROM partition_head"),
    ).toHaveLength(bootstrap.length);
    {
      using restored = await opened(backup, store, "restore");
      expect(restored.fence.recoveryEpoch).toBe(epoch + 1);
      expect(
        rows(backup.databasePath, "SELECT quarantine_until FROM instance_root"),
      ).toEqual([{ quarantine_until: 360_220 }]);
      await expectPartitions(backup, store, [...added, unused]);
      for (const table of [
        "partition_head",
        "access_revision",
        "propagation",
        "event_record",
        "source_fence",
        "invalidation",
      ]) {
        const all = `SELECT * FROM ${table} ORDER BY 1,2,3`;
        expect(rows(backup.databasePath, all)).toEqual(
          rows(config.databasePath, all),
        );
      }
      expect(await restored.recordDirectoryGrant(grant)).toEqual(unchanged);
    }
    // The restored copy serves on its own from here.
    using hub = await opened(backup, store);
    expect(await hub.recordSourceObservation(ci)).toEqual(unchanged);
  },

  async "requires a restore when a partition and its decision are both missing"(
    dir,
    store,
  ) {
    const config = provisionedHub(dir);
    const backup = { ...config, databasePath: join(dir, "backup.sqlite") };
    {
      using _established = await opened(config, store);
    }
    {
      using db = new Database(config.databasePath);
      db.query("VACUUM INTO ?").run(backup.databasePath);
    }
    {
      using hub = await opened(config, store);
      expect(await hub.addPartition(trackerP)).toEqual(accepted);
      const tracked = { ...trusted, kind: "tracker", observation } as const;
      expect(await hub.recordSourceObservation(tracked)).toEqual(accepted);
    }
    expect(await recover(backup, store)).toEqual({
      ok: false,
      code: "restore-required",
    });
  },

  async "refuses partitions that the two stores cannot both account for"(
    dir,
    store,
  ) {
    const config = provisionedHub(dir);
    // Another instance's heads in the same log are not this instance's.
    await store.insertHead("other", "host:foreign");
    {
      using _hub = await opened(config, store);
    }
    await expectPartitions(config, store, []);
    const local = (statement: string) => {
      using db = new Database(config.databasePath);
      db.run(statement);
    };
    local(
      "INSERT INTO partition_head VALUES ('host:local','host',0,NULL,NULL)",
    );
    const refused = { ok: false, code: "unknown-head" } as const;
    expect(await recover(config, store)).toEqual(refused);
    expect(await recover(config, store, "restore")).toEqual(refused);
    local("DELETE FROM partition_head WHERE p='host:local'");
    await store.insertHead(instance.instanceId, "unknown:key");
    expect(await recover(config, store, "restore")).toEqual({
      ok: false,
      code: "invalid-anchor-evidence",
    });
  },

  async "creates a head only under the live fence"(_dir, { log, coordinator }) {
    const store = { log, coordinator } as PartitionLog;
    const live = await fence(store);
    const stale = { ok: false, code: "stale-fence" } as const;
    const invalid = { ok: false, code: "invalid-input" } as const;
    for (const other of [
      { ...live, coordinatorFenceToken: live.coordinatorFenceToken + 1 },
      { ...live, recoveryEpoch: live.recoveryEpoch + 1 },
    ])
      expect(await log.addPartition(other, hostP)).toEqual(stale);
    expect(
      await log.addPartition({ ...live, instanceId: "absent" }, hostP),
    ).toEqual({ ok: false, code: "unknown-head" });
    for (const partition of ["", "work", "host:", "unknown:key", "host:\0"])
      expect(await log.addPartition(live, partition)).toEqual(invalid);
    expect(await log.readPartitions(live)).toEqual({
      ok: true,
      value: bootstrap,
    });
    expect(await log.addPartition(live, hostP)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await log.addPartition(live, hostP)).toEqual({
      ok: false,
      code: "duplicate-operation",
    });
    const advanced = await coordinator.advanceFence(live, "reconcile");
    if (!advanced.ok) assert.fail(advanced.code);
    expect(await log.addPartition(live, repoP)).toEqual(stale);
    expect(
      await log.readTail({
        ...advanced.value,
        partition: hostP,
        localHead: EMPTY_RECOVERY_CHECKPOINT,
      }),
    ).toMatchObject(empty);
  },
};
