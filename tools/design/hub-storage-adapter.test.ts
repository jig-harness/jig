import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectSpawnExited } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  connect,
  gatedWriter,
  orderedPartitions,
} from "../../packages/hub/src/storage/connection.ts";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import {
  type ExclusiveTarget,
  type HubStorage,
  type ListenerStorageConfig,
  openHubStorage,
  repoPartition,
  type SourcePosition,
  trackerPartition,
  type WorkClaim,
} from "../../packages/hub/src/storage/index.ts";

const instance = {
  instanceId: "sample",
  generation: 1,
  manifestDigest: "manifest",
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-storage-"));
  const config = { databasePath: join(dir, "hub.sqlite"), instance };
  const db = new Database(config.databasePath, { create: true });
  migrateHub(db);
  db.exec(`
    INSERT INTO instance_root VALUES (1,'sample',1,'manifest',0);
    INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),
      ('work','work',0,NULL,NULL),
      ('host:runner','host',0,NULL,NULL),('tracker:tracker','tracker',0,NULL,NULL)`);
  db.query("INSERT INTO partition_head VALUES (?, 'repo', 0, NULL, NULL)").run(
    repoPartition("forge", "repository"),
  );
  return {
    config,
    db,
    dir,
    [Symbol.dispose]() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const observation = {
  sourceInstanceId: "tracker",
  itemId: "item",
  sourceRevision: 1,
  observedAtMs: 100,
  state: "open",
} as const;

const trusted = { trust: "trusted", coverage: "complete" } as const;

test("refuses a foreign instance, absent bootstrap heads and unsafe stored integers", () => {
  using f = fixture();
  expect(() =>
    openHubStorage({
      ...f.config,
      instance: { ...instance, instanceId: "other" },
    }),
  ).toThrow(/instance identity/);
  let missing: unknown;
  try {
    openHubStorage({
      ...f.config,
      databasePath: join(f.dir, "missing.sqlite"),
    });
  } catch (error) {
    missing = error;
  }
  expect(missing).toMatchObject({
    name: "HubStorageError",
    code: "invalid-database",
  });
  expect((missing as Error).cause).toBeInstanceOf(Error);
  const foreign = join(f.dir, "foreign.sqlite");
  {
    using raw = new Database(foreign, { create: true });
    raw.exec("CREATE TABLE other (id INTEGER)");
  }
  let foreignError: unknown;
  try {
    openHubStorage({ ...f.config, databasePath: foreign });
  } catch (error) {
    foreignError = error;
  }
  expect(foreignError).toMatchObject({
    name: "HubStorageError",
    code: "invalid-database",
    message: "foreign SQLite database",
  });
  expect((foreignError as Error).cause).toBeInstanceOf(Error);
  f.db.exec("UPDATE instance_root SET generation=9007199254740993");
  let badGeneration: unknown;
  try {
    openHubStorage(f.config);
  } catch (error) {
    badGeneration = error;
  }
  expect(badGeneration).toMatchObject({
    name: "HubStorageError",
    code: "invalid-database",
  });
  expect((badGeneration as Error).message).toMatch(/instance_root\.generation/);
  expect((badGeneration as Error).cause).toBeInstanceOf(Error);
  f.db.exec("UPDATE instance_root SET generation=1");
  f.db.exec("DELETE FROM partition_head WHERE p='work'");
  expect(() => openHubStorage(f.config)).toThrow(/work partition/);
  f.db.exec(`INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL);
    DELETE FROM partition_head WHERE p='directory'`);
  expect(() => openHubStorage(f.config)).toThrow(/directory partition/);
  f.db.exec(
    `INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL)`,
  );
  f.db
    .query("INSERT INTO source_fence VALUES (?,'target',9007199254740993)")
    .run(repoPartition("forge", "repository"));
  expect(() => openHubStorage(f.config)).toThrow(/source_fence.*latest/);
  f.db.exec("UPDATE source_fence SET latest=1.5");
  expect(() => openHubStorage(f.config)).toThrow(/source_fence.*latest/);
  f.db.exec("UPDATE source_fence SET latest=9007199254740991");
  using store = openHubStorage(f.config);
  expect(store.partitionHead("directory")?.sequence).toBe(0);
  using verified = new Database(f.config.databasePath, { readonly: true });
  expect(verified.query("PRAGMA journal_mode").values()[0]).toEqual(["wal"]);
});

test("rolls back the source record, fence, refresh obligation and head together", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  f.db.exec(`CREATE TRIGGER stop_head BEFORE UPDATE ON partition_head
    WHEN NEW.p='tracker:tracker' BEGIN SELECT RAISE(ABORT,'forced rollback'); END`);
  let failure: unknown;
  try {
    store.recordSourceObservation({ ...trusted, kind: "tracker", observation });
  } catch (error) {
    failure = error;
  }
  expect(failure).toHaveProperty("cause.message", "forced rollback");
  expect(f.db.query("SELECT * FROM observation").all()).toEqual([]);
  expect(f.db.query("SELECT * FROM source_fence").all()).toEqual([]);
  expect(f.db.query("SELECT * FROM invalidation").all()).toEqual([]);
  expect(store.partitionHead("tracker:tracker")?.sequence).toBe(0);
  f.db.exec("DROP TRIGGER stop_head");
  expect(
    store.recordSourceObservation({ ...trusted, kind: "tracker", observation }),
  ).toEqual({ ok: true, changed: true });
  expect(store.partitionHead("tracker:tracker")?.sequence).toBe(1);
  expect(
    f.db.query("SELECT watermark, applied_ms FROM invalidation").get(),
  ).toEqual({
    watermark: 1,
    applied_ms: null,
  });
  expect(
    store.recordSourceObservation({ ...trusted, kind: "tracker", observation }),
  ).toEqual({ ok: true, changed: false });
  expect(
    store.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation: { ...observation, title: "different" },
    }),
  ).toEqual({ ok: false, code: "revision-conflict" });
  expect(store.partitionHead("tracker:tracker")?.sequence).toBe(1);
});

const accepted = { ok: true, changed: true } as const;
const unchanged = { ok: true, changed: false } as const;
const host = { hostId: "runner", boot: "boot", grantRevision: 1, nowMs: 200 };
const grant = {
  subject: host.hostId,
  revision: host.grantRevision,
  incarnation: host.boot,
  enabled: true,
  expiresAtMs: 10_000,
  scopeDigest: "scope",
  scope: ["target"],
  destinations: ["work", "host:runner"],
  actor: "admin",
  recordedAtMs: 100,
};
const branch = {
  kind: "branch",
  sourceInstanceId: "forge",
  repositoryId: "repository",
  ref: "refs/heads/topic",
} as const;
const assignment = {
  kind: "tracker-assignment",
  sourceInstanceId: "tracker",
  workspaceId: "workspace",
  itemId: "item",
} as const;

function propagate(store: HubStorage, destination: string) {
  const input = {
    subject: grant.subject,
    revision: grant.revision,
    destination,
  };
  expect(store.applyDirectoryGrant(input)).toEqual(accepted);
  expect(store.confirmDirectoryGrant(input, 110)).toEqual(accepted);
}

function sourcePosition(store: HubStorage): SourcePosition {
  expect(
    store.recordSourceObservation({ ...trusted, kind: "tracker", observation }),
  ).toEqual(accepted);
  const position = store.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  if (!position)
    throw new TypeError("expected the recorded source invalidation");
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 110)).toEqual(accepted);
  return position;
}

function offer(
  store: HubStorage,
  id: string,
  position: SourcePosition,
  target: ExclusiveTarget,
) {
  return store.recordWorkOffer({
    ...host,
    workId: id,
    offerId: id,
    target: id,
    evaluation: 1,
    evidenceRevision: 1,
    remaining: 1,
    expiresAtMs: 500,
    targets: [target],
    inputs: [position],
  });
}

function claimInput(id: string): WorkClaim {
  return { ...host, offerId: id, leaseId: `lease-${id}`, expiresAtMs: 400 };
}

test("refuses confirmation and admission when the applied source delta is missing", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const position = sourcePosition(store);
  expect(store.confirmSourceInvalidation(position, 120)).toEqual(unchanged);
  expect(offer(store, "prepared", position, branch)).toEqual(accepted);
  f.db
    .query("UPDATE invalidation SET delta=?")
    .run(
      '{"entity":"mismatch","kind":"tracker","sourceRevision":1,"version":1}',
    );
  expect(offer(store, "mismatched", position, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(position, 125)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  f.db.exec("DELETE FROM invalidation");
  expect(store.confirmSourceInvalidation(position, 130)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(offer(store, "new", position, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.claimWork(claimInput("prepared"))).toEqual({
    ok: false,
    code: "stale-evidence",
  });
});

test("refreshes a stable work order and invalidates prior offers without resetting its budget", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const position = sourcePosition(store);
  expect(offer(store, "stable", position, branch)).toEqual(accepted);
  expect(
    store.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation: { ...observation, sourceRevision: 2 },
    }),
  ).toEqual(accepted);
  const latest = { ...position, watermark: 2 };
  expect(store.applySourceInvalidation(latest)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(latest, 120)).toEqual(accepted);
  const refresh = {
    ...host,
    workId: "stable",
    offerId: "next",
    target: "stable",
    evaluation: 2,
    evidenceRevision: 2,
    remaining: 99,
    expiresAtMs: 500,
    targets: [branch],
    inputs: [latest],
  };
  expect(store.recordWorkOffer(refresh)).toEqual(accepted);
  expect(store.recordWorkOffer({ ...refresh, offerId: "next-again" })).toEqual(
    accepted,
  );
  expect(
    store.recordWorkOffer({
      ...refresh,
      offerId: "other-targets",
      targets: [assignment],
    }),
  ).toEqual({ ok: false, code: "stale-evidence" });
  expect(
    f.db.query("SELECT status FROM offer WHERE offer_id='stable'").get(),
  ).toEqual({ status: "invalidated" });
  expect(store.claimWork(claimInput("stable"))).toEqual({
    ok: false,
    code: "work-unavailable",
  });
  expect(
    store.recordWorkOffer({
      ...refresh,
      offerId: "old-evaluation",
      evaluation: 1,
    }),
  ).toEqual({ ok: false, code: "stale-evidence" });
  expect(
    store.recordWorkOffer({
      ...refresh,
      offerId: "old-evidence",
      evaluation: 3,
      evidenceRevision: 1,
    }),
  ).toEqual({ ok: false, code: "stale-evidence" });
  expect(
    store.recordWorkOffer({
      ...refresh,
      offerId: "different-target",
      evaluation: 3,
      target: "different",
    }),
  ).toEqual({ ok: false, code: "stale-evidence" });
  expect(
    f.db
      .query("SELECT target,evidence_rev,evaluation,remaining FROM work_order")
      .get(),
  ).toEqual({ target: "stable", evidence_rev: 2, evaluation: 2, remaining: 1 });
  expect(store.claimWork(claimInput("next"))).toEqual(accepted);
});

test("a contended writer returns the SQLite code as a typed refusal", () => {
  using f = fixture();
  const { db, sqlite } = connect(f.config);
  using connection = sqlite;
  connection.exec("PRAGMA busy_timeout=0");
  const write = gatedWriter(db);
  f.db.exec("BEGIN IMMEDIATE");
  try {
    const refusal = write("tracker:tracker", [], () => accepted);
    expect(refusal).toEqual({
      ok: false,
      code: "busy",
      sqliteCode: "SQLITE_BUSY",
      sqliteErrno: 5,
    });
    expect(Object.keys(refusal)).not.toContain("cause");
    if (refusal.ok || refusal.code !== "busy")
      throw new TypeError("expected a busy refusal");
    expect(refusal.cause).toBeInstanceOf(Error);
    expect((refusal.cause as Error).message).toMatch(/locked/i);
  } finally {
    f.db.exec("ROLLBACK");
  }
  expect(
    f.db
      .query("SELECT applied_seq FROM partition_head WHERE p='tracker:tracker'")
      .get(),
  ).toEqual({ applied_seq: 0 });
});

test("applies source invalidations in order, and webhook hints cannot authorize work", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const position = sourcePosition(store);
  const delivery = {
    partition: position.partition,
    target: position.target,
    receivedAtMs: 100,
    bodyDigest: `sha256:${"a".repeat(64)}`,
    authenticatedIdentity: "delivery",
    providerDeliveryId: "hint",
  };
  expect(() =>
    store.recordWebhookDelivery({
      ...delivery,
      providerDeliveryId: 7 as never,
    }),
  ).toThrow(/invalid Hub identifier/);
  expect(store.recordWebhookDelivery(delivery)).toEqual(accepted);
  expect(
    store.recordWebhookDelivery({
      ...delivery,
      providerDeliveryId: "other-hint",
    }),
  ).toEqual(unchanged);
  expect(
    store.recordWebhookDelivery({
      ...delivery,
      bodyDigest: `sha256:${"b".repeat(64)}`,
    }),
  ).toEqual({ ok: false, code: "revision-conflict" });
  const hint = { ...position, watermark: 2 };
  const confirmation = { ...position, watermark: 3 };
  expect(store.applySourceInvalidation(confirmation)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(hint, 180)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.applySourceInvalidation(hint)).toEqual(accepted);
  expect(store.applySourceInvalidation(confirmation)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(hint, 180)).toEqual(accepted);
  for (const observedAtMs of [
    observation.observedAtMs - 50,
    observation.observedAtMs,
    Date.now() - 1000,
    Date.now(),
    Date.now() + 1,
  ]) {
    expect(
      store.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: { ...observation, observedAtMs },
      }),
    ).toEqual(unchanged);
  }
  expect(
    f.db
      .query("SELECT latest FROM source_fence WHERE p=? AND target=?")
      .get(position.partition, position.target),
  ).toEqual({ latest: 2 });
  expect(store.applySourceInvalidation(confirmation)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(confirmation, 180)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.confirmSourceInvalidation(hint, 195)).toEqual(unchanged);
  expect(offer(store, "pending", hint, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.nextSourceInvalidation(position.partition)).toBeUndefined();
});

test("records host status and monotonic checkpoints only under the current propagated grant", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const status = {
    kind: "host.status",
    v: 1,
    id: "status",
    payload: {
      hostSampleSeq: 2,
      sampledAtMs: 190,
      availableSlots: 1,
      activeAttempts: 0,
      degraded: false,
    },
  } as const;
  const ack = {
    kind: "host.ack",
    v: 1,
    id: "ack",
    payload: { streamSeq: 3, cursor: "c".repeat(32) },
  } as const;
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  expect(store.recordDirectoryGrant(grant)).toEqual(unchanged);
  expect(store.recordHostStatus(host, status)).toEqual({
    ok: false,
    code: "grant-unavailable",
  });
  propagate(store, "host:runner");
  expect(store.recordHostStatus(host, status)).toEqual(accepted);
  expect(store.recordHostStatus(host, status)).toEqual(unchanged);
  expect(
    store.recordHostStatus(host, {
      ...status,
      payload: { ...status.payload, hostSampleSeq: 1 },
    }),
  ).toEqual({ ok: false, code: "stale-revision" });
  expect(
    store.recordHostStatus(host, {
      ...status,
      payload: { ...status.payload, sampledAtMs: 195 },
    }),
  ).toEqual({ ok: false, code: "revision-conflict" });
  expect(store.acknowledgeHostFeed(host, ack)).toEqual(accepted);
  expect(
    store.acknowledgeHostFeed(host, {
      ...ack,
      payload: { ...ack.payload, streamSeq: 1 },
    }),
  ).toEqual(unchanged);
  expect(f.db.query("SELECT count(*) AS count FROM observation").get()).toEqual(
    { count: 2 },
  );
  expect(f.db.query("SELECT stream_seq FROM stream_delta").values()).toEqual([
    [2],
  ]);
  expect(
    store.recordDirectoryGrant({
      ...grant,
      revision: 2,
      destinations: [],
      enabled: false,
    }),
  ).toEqual(accepted);
  expect(store.recordHostStatus(host, status)).toEqual({
    ok: false,
    code: "grant-unavailable",
  });
  const closure = {
    subject: host.hostId,
    revision: 2,
    destination: "host:runner",
  };
  expect(store.confirmDirectoryGrant(closure, 240)).toEqual({
    ok: false,
    code: "grant-unavailable",
  });
  expect(store.applyDirectoryGrant(closure)).toEqual(accepted);
  expect(store.confirmDirectoryGrant(closure, 240)).toEqual(accepted);
});

test("commits owner leases and stops in work, and refuses missing logical locks", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    orderedPartitions([
      "tracker:t",
      "repo:\u{10000}",
      "work",
      "repo:\uE000",
      "directory",
      "work",
    ]),
  ).toEqual([
    "directory",
    "work",
    "repo:\uE000",
    "repo:\u{10000}",
    "tracker:t",
  ]);
  expect(
    store.recordDirectoryGrant({
      ...grant,
      destinations: ["host:absent", ...grant.destinations],
    }),
  ).toEqual({ ok: false, code: "missing-partition" });
  expect(store.partitionHead("directory")?.sequence).toBe(0);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const owner = {
    ...host,
    repository: "repository",
    leaseId: "owner",
    expiresAtMs: 300,
  };
  expect(store.acquireOwnerLease(owner)).toEqual(accepted);
  expect(
    store.acquireOwnerLease({ ...owner, leaseId: "rival", nowMs: 290 }),
  ).toEqual({ ok: false, code: "lease-unavailable" });
  const position = sourcePosition(store);
  expect(offer(store, "stopped", position, branch)).toEqual(accepted);
  const stop = {
    requestId: "stop",
    target: "stopped",
    action: "stop",
    actor: "admin",
    revision: 1,
  } as const;
  expect(store.recordWorkControl(stop)).toEqual(accepted);
  expect(store.recordWorkControl(stop)).toEqual(unchanged);
  expect(store.claimWork(claimInput("stopped"))).toEqual({
    ok: false,
    code: "work-unavailable",
  });
  expect(f.db.query("SELECT status FROM offer").get()).toEqual({
    status: "invalidated",
  });
  expect(f.db.query("SELECT generation FROM owner_lease").get()).toEqual({
    generation: 1,
  });
});

test("records forge and CI observations in the canonical repository partition", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const forgeObservation = {
    sourceInstanceId: "forge",
    repo: "owner/repository",
    prNumber: 7,
    sourceRevision: 1,
    observedAtMs: 120,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    mergeableState: "clean",
    unresolvedThreadCount: 0,
    approvalEvidence: {
      baseRef: "main",
      forgeDecision: "approved",
      coverage: "partial",
      decisionChangedAtMs: 110,
      requirementsDigest: `sha256:${"c".repeat(64)}`,
      events: [] as never[],
    },
  } as const;
  expect(
    store.recordSourceObservation({
      trust: "trusted",
      coverage: "complete",
      kind: "forge",
      repositoryId: "repository",
      observation: forgeObservation,
    }),
  ).toEqual(accepted);
  const forgePosition = store.nextSourceInvalidation(
    repoPartition("forge", "repository"),
  );
  expect(forgePosition).toEqual({
    partition: repoPartition("forge", "repository"),
    target: '["pull",7]',
    watermark: 1,
  });
  const approval = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='approval'",
    )
    .get();
  expect(JSON.parse(approval?.body ?? "null")).toEqual({
    version: 1,
    decision: "approved",
    coverage: "partial",
    baseRef: "main",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    decisionChangedAtMs: 110,
    requirementsDigest: `sha256:${"c".repeat(64)}`,
    events: [],
  });
  expect(
    f.db.query("SELECT coverage FROM observation WHERE source='forge'").get(),
  ).toEqual({ coverage: "complete" });
  const ciObservation = {
    sourceInstanceId: "forge",
    repo: "owner/repository",
    provider: "github-actions",
    runId: "run",
    runAttempt: 1,
    headSha: "a".repeat(40),
    checkName: "gates",
    sourceRevision: 1,
    observedAtMs: 130,
    status: "passed",
  } as const;
  const ci = {
    ...trusted,
    kind: "ci" as const,
    repositoryId: "repository",
    observation: ciObservation,
  };
  expect(store.recordSourceObservation(ci)).toEqual(accepted);
  const position = store.nextSourceInvalidation(
    repoPartition("forge", "repository"),
  );
  expect(position?.target).toBe(`["commit","${"a".repeat(40)}"]`);
  if (!position) throw new Error("missing CI invalidation");
  expect(
    f.db.query("SELECT coverage FROM observation WHERE source='ci'").get(),
  ).toEqual({ coverage: "complete" });
  expect(
    store.recordSourceObservation({
      ...ci,
      trust: "connector",
      observation: { ...ciObservation, checkName: "build" },
    }),
  ).toEqual(accepted);
  expect(
    store.recordSourceObservation({
      ...ci,
      observation: { ...ciObservation, observedAtMs: Date.now() + 1 },
    }),
  ).toEqual(unchanged);
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 120)).toEqual(accepted);
  expect(
    store.nextSourceInvalidation(repoPartition("forge", "repository")),
  ).toEqual({ ...position, watermark: 2 });
  expect(
    store.recordSourceObservation({
      ...ci,
      observation: { ...ciObservation, checkName: "other" },
    }),
  ).toEqual(accepted);
  expect(
    f.db
      .query("SELECT latest FROM source_fence WHERE p=? AND target=?")
      .get(position.partition, position.target),
  ).toEqual({ latest: 3 });
});

test("trusted source revisions can confirm equal or newer connector hints", () => {
  for (const connectorRevision of [1, 2]) {
    using f = fixture();
    using store = openHubStorage(f.config);
    const confirmation = { ...trusted, kind: "tracker" as const, observation };
    expect(
      store.recordSourceObservation({
        ...confirmation,
        trust: "connector",
        observation: { ...observation, sourceRevision: connectorRevision },
      }),
    ).toEqual(accepted);
    expect(store.recordSourceObservation(confirmation)).toEqual(accepted);
    expect(store.recordSourceObservation(confirmation)).toEqual(unchanged);
    const hint = store.nextSourceInvalidation(
      trackerPartition(observation.sourceInstanceId),
    );
    if (!hint) throw new Error("missing connector invalidation");
    expect(store.applySourceInvalidation(hint)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(hint, 110)).toEqual(accepted);
    const position = { ...hint, watermark: 2 };
    expect(store.applySourceInvalidation(position)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(position, 120)).toEqual(accepted);
    expect(offer(store, "confirmed", position, branch)).toEqual(accepted);
    expect(
      store.recordSourceObservation({
        ...confirmation,
        trust: "connector",
        observation: {
          ...observation,
          sourceRevision: connectorRevision + 1,
          observedAtMs: 125,
        },
      }),
    ).toEqual(accepted);
    for (const observedAtMs of [
      observation.observedAtMs - 50,
      observation.observedAtMs,
      125,
      Date.now() - 1000,
      Date.now(),
      Date.now() + 1,
    ]) {
      expect(
        store.recordSourceObservation({
          ...confirmation,
          observation: { ...observation, observedAtMs },
        }),
      ).toEqual(unchanged);
    }
    const pendingHint = { ...hint, watermark: 3 };
    expect(
      store.nextSourceInvalidation(
        trackerPartition(observation.sourceInstanceId),
      ),
    ).toEqual(pendingHint);
    expect(store.applySourceInvalidation(pendingHint)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(pendingHint, 130)).toEqual(accepted);
    expect(offer(store, "hint", pendingHint, branch)).toEqual({
      ok: false,
      code: "stale-evidence",
    });
    const reread = {
      ...confirmation,
      observation: {
        ...observation,
        sourceRevision: connectorRevision + 1,
        observedAtMs: 140,
      },
    };
    expect(store.recordSourceObservation(reread)).toEqual(accepted);
    const confirmed = { ...hint, watermark: 4 };
    expect(store.applySourceInvalidation(confirmed)).toEqual(accepted);
    expect(store.confirmSourceInvalidation(confirmed, 140)).toEqual(accepted);
    expect(offer(store, "confirmed-hint", confirmed, branch)).toEqual(accepted);
  }
});

test("legacy source rows without provenance require a fresh trusted read", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const input = { ...trusted, kind: "tracker" as const, observation };
  expect(store.recordSourceObservation(input)).toEqual(accepted);
  f.db.exec(`
    UPDATE observation SET event_id='[null,"item"]', details=json_remove(details,'$.trust','$.coverage');
    UPDATE invalidation SET delta=json_remove(delta,'$.trust','$.coverage');
  `);
  const legacy = store.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  if (!legacy) throw new Error("missing legacy invalidation");
  expect(store.applySourceInvalidation(legacy)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(legacy, 110)).toEqual(accepted);
  expect(offer(store, "legacy", legacy, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
  expect(store.recordSourceObservation(input)).toEqual(accepted);
  const position = { ...legacy, watermark: 2 };
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 120)).toEqual(accepted);
  expect(offer(store, "refreshed", position, branch)).toEqual(accepted);
  for (const body of [
    "{",
    '{"version":1,"trust":"trusted","coverage":"complete","observation":{}}',
  ]) {
    f.db
      .query("UPDATE observation SET details=? WHERE event_id LIKE 'trusted:%'")
      .run(body);
    expect(offer(store, "corrupt", position, branch)).toEqual({
      ok: false,
      code: "stale-evidence",
    });
  }
});

test("connector observations are hints and cannot authorize work", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(
    store.recordSourceObservation({
      trust: "connector",
      coverage: "complete",
      kind: "tracker",
      observation,
    }),
  ).toEqual(accepted);
  const position = store.nextSourceInvalidation(trackerPartition("tracker"));
  if (!position) throw new TypeError("expected the connector invalidation");
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 110)).toEqual(accepted);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  expect(offer(store, "connector-hint", position, branch)).toEqual({
    ok: false,
    code: "stale-evidence",
  });
});

test("resumes pending grant propagation and verifies the applied state before confirming", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  expect(store.pendingDirectoryGrants("work")).toEqual([
    { subject: grant.subject, revision: 1, destination: "work" },
  ]);
  expect(store.outstandingDirectoryGrants(grant.subject, 1)).toEqual([
    "host:runner",
    "work",
  ]);
  expect(
    store.applyDirectoryGrant({
      subject: grant.subject,
      revision: 1,
      destination: "work",
    }),
  ).toEqual(accepted);
  f.db.exec(
    "UPDATE access_revision SET enabled=0 WHERE p='work' AND subject='runner'",
  );
  expect(
    store.confirmDirectoryGrant(
      { subject: grant.subject, revision: 1, destination: "work" },
      110,
    ),
  ).toEqual({ ok: false, code: "grant-unavailable" });
  f.db.exec(
    "UPDATE access_revision SET enabled=1 WHERE p='work' AND subject='runner'",
  );
  expect(
    store.recordDirectoryGrant({
      ...grant,
      revision: 2,
      destinations: ["work", "host:runner"],
      enabled: false,
    }),
  ).toEqual(accepted);
  expect(store.pendingDirectoryGrants("work")).toEqual([
    { subject: grant.subject, revision: 2, destination: "work" },
  ]);
  expect(
    store.applyDirectoryGrant({
      subject: grant.subject,
      revision: 1,
      destination: "work",
    }),
  ).toEqual({ ok: false, code: "grant-unavailable" });
  expect(
    store.applyDirectoryGrant({
      subject: grant.subject,
      revision: 2,
      destination: "work",
    }),
  ).toEqual(accepted);
  expect(
    store.confirmDirectoryGrant(
      { subject: grant.subject, revision: 1, destination: "work" },
      120,
    ),
  ).toEqual({ ok: false, code: "grant-unavailable" });
  expect(store.outstandingDirectoryGrants(grant.subject, 1)).toEqual([
    "host:runner",
    "work",
  ]);
  f.db.exec("UPDATE access_revision SET scope_body='{}' WHERE p='work'");
  expect(
    store.confirmDirectoryGrant(
      { subject: grant.subject, revision: 2, destination: "work" },
      124,
    ),
  ).toEqual({ ok: false, code: "grant-unavailable" });
  expect(store.outstandingDirectoryGrants(grant.subject, 1)).toEqual([
    "host:runner",
    "work",
  ]);
  f.db.exec(
    `UPDATE access_revision SET scope_body=(SELECT scope_body FROM access_revision WHERE p='directory') WHERE p='work'`,
  );
  expect(
    store.confirmDirectoryGrant(
      { subject: grant.subject, revision: 2, destination: "work" },
      125,
    ),
  ).toEqual(accepted);
  expect(store.pendingDirectoryGrants("work")).toEqual([]);
  expect(store.outstandingDirectoryGrants(grant.subject, 1)).toEqual([
    "host:runner",
  ]);
  expect(store.outstandingDirectoryGrants(grant.subject, 2)).toEqual([
    "host:runner",
  ]);
});

test("keeps a partially spent work order's remaining budget when it refreshes", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const position = sourcePosition(store);
  const record = (
    offerId: string,
    evaluation: number,
    evidenceRevision: number,
    remaining: number,
    input: SourcePosition = position,
  ) =>
    store.recordWorkOffer({
      ...host,
      workId: "spent",
      offerId,
      target: "spent",
      evaluation,
      evidenceRevision,
      remaining,
      expiresAtMs: 500,
      targets: [branch],
      inputs: [input],
    });
  expect(record("first", 1, 1, 2)).toEqual(accepted);
  expect(
    store.claimWork({
      ...host,
      offerId: "first",
      leaseId: "first",
      expiresAtMs: 400,
    }),
  ).toEqual(accepted);
  expect(
    f.db.query("SELECT remaining FROM work_order WHERE work_id='spent'").get(),
  ).toEqual({ remaining: 1 });
  expect(
    store.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation: { ...observation, sourceRevision: 2 },
    }),
  ).toEqual(accepted);
  const latest = { ...position, watermark: 2 };
  expect(store.applySourceInvalidation(latest)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(latest, 120)).toEqual(accepted);
  expect(record("next", 2, 2, 99, latest)).toEqual(accepted);
  expect(
    f.db.query("SELECT remaining FROM work_order WHERE work_id='spent'").get(),
  ).toEqual({ remaining: 1 });
});

test("refuses a stored work offer that breaks the offer invariants", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  propagate(store, "work");
  const position = sourcePosition(store);
  expect(offer(store, "stored", position, branch)).toEqual(accepted);
  const invalid = {
    version: 1,
    targets: [{ kind: "branch", id: "[]" }],
    inputs: [
      {
        partition: position.partition,
        target: position.target,
        watermark: 1,
      },
    ],
  };
  f.db
    .query("UPDATE offer SET payload=? WHERE offer_id='stored'")
    .run(JSON.stringify(invalid));
  expect(() => store.claimWork(claimInput("stored"))).toThrow(
    /invalid stored Hub work offer/,
  );
});

function competingClaim(
  config: ListenerStorageConfig,
  configPath: string,
  id: string,
) {
  const modulePath = fileURLToPath(
    new URL("../../packages/hub/src/storage/index.ts", import.meta.url),
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${configPath}`,
      "-e",
      `import { openHubStorage } from ${JSON.stringify(modulePath)};
      using store = openHubStorage(${JSON.stringify(config)});
      console.log("ready");
      for await (const chunk of Bun.stdin.stream()) { if (chunk.length) break; }
      console.log("claiming");
      console.log(JSON.stringify(store.claimWork(${JSON.stringify(claimInput(id))})));
    `,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 8000 },
  );
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    child,
    async line() {
      while (!buffer.includes("\n")) {
        const part = await reader.read();
        if (part.done) return buffer;
        buffer += decoder.decode(part.value, { stream: true });
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return line;
    },
    [Symbol.dispose]() {
      reader.releaseLock();
      if (child.exitCode === null) child.kill();
    },
  };
}

for (const target of [branch, assignment]) {
  test(`one of two independent writers wins the ${target.kind} claim`, async () => {
    using f = fixture();
    using store = openHubStorage(f.config);
    expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
    propagate(store, "work");
    const position = sourcePosition(store);
    expect(offer(store, "a", position, target)).toEqual(accepted);
    const rival =
      target.kind === "tracker-assignment"
        ? { ...target, sourceInstanceId: "another-source" }
        : target;
    expect(offer(store, "b", position, rival)).toEqual(accepted);
    const before = store.partitionHead("work")?.sequence ?? -1;
    const configPath = join(f.dir, "bunfig.toml");
    writeFileSync(configPath, "");
    using a = competingClaim(f.config, configPath, "a");
    using b = competingClaim(f.config, configPath, "b");
    expect(await Promise.all([a.line(), b.line()])).toEqual(["ready", "ready"]);
    // Both connections are open and verified; release both contenders at once
    // so their claim decisions race on the SQLite writer lock. Contention
    // itself is witnessed deterministically by the single-writer test above.
    a.child.stdin.end();
    b.child.stdin.end();
    expect(await Promise.all([a.line(), b.line()])).toEqual([
      "claiming",
      "claiming",
    ]);
    await Promise.all([
      expectSpawnExited(a.child, 0),
      expectSpawnExited(b.child, 0),
    ]);
    const outcomes = (await Promise.all([a.line(), b.line()])).map((line) =>
      JSON.parse(line),
    );
    expect(outcomes).toContainEqual(accepted);
    expect(outcomes).toContainEqual({
      ok: false,
      code: "exclusive-target-conflict",
    });
    expect(store.partitionHead("work")?.sequence).toBe(before + 1);
    expect(
      f.db.query("SELECT resource_kind FROM exclusive_target").values(),
    ).toEqual([[target.kind]]);
    expect(f.db.query("SELECT count(*) FROM attempt").values()).toEqual([[1]]);
    expect(
      f.db.query("SELECT sum(remaining) FROM work_order").values(),
    ).toEqual([[1]]);
  }, 10_000);
}
