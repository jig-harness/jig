import { Database, SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectSpawnExited } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  connect,
  type Decision,
  gatedWriter,
  orderedPartitions,
} from "../../packages/hub/src/storage/connection.ts";
import {
  HubStorageError,
  type ListenerStorageConfig,
  openHubStorage,
  repoPartition,
  type SourcePosition,
} from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  assignment,
  branch,
  claimInput,
  fixture,
  grant,
  host,
  instance,
  observation,
  offer,
  ownerEnrollment,
  propagate,
  sourcePosition,
  trusted,
  unchanged,
  databaseAt,
  onPostgres,
} from "./hub-storage-fixture.ts";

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
  if (!onPostgres) expect((badGeneration as Error).cause).toBeInstanceOf(Error);
  f.db.exec("UPDATE instance_root SET generation=1");
  f.db.exec("DELETE FROM partition_head WHERE p='work'");
  expect(() => openHubStorage(f.config)).toThrow(/work partition/);
  f.db.exec(`INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL);
    DELETE FROM partition_head WHERE p='directory'`);
  expect(() => openHubStorage(f.config)).toThrow(/directory partition/);
  f.db.exec(
    `INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL)`,
  );
  // PostgreSQL's number check: hub-postgres-store.test.ts.
  if (onPostgres) return;
  f.db
    .query("INSERT INTO source_fence VALUES (?,'target',9007199254740993)")
    .run(repoPartition("forge", "repository"));
  expect(() => openHubStorage(f.config)).toThrow(/source_fence.*latest/);
  f.db.exec("UPDATE source_fence SET latest=1.5");
  expect(() => openHubStorage(f.config)).toThrow(/source_fence.*latest/);
  f.db.exec("UPDATE source_fence SET latest=9007199254740991");
  using store = openHubStorage(f.config);
  expect(store.partitionHead("directory")?.sequence).toBe(0);
  using verified = databaseAt(f.config.databasePath, { readonly: true });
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
  expect(failure).toBeInstanceOf(HubStorageError);
  expect(failure).toMatchObject({
    name: "HubStorageError",
    code: "storage-error",
  });
  expect((failure as HubStorageError).cause).toBeInstanceOf(
    onPostgres ? Error : SQLiteError,
  );
  expect((failure as HubStorageError).cause).toHaveProperty(
    "message",
    "forced rollback",
  );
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

test.skipIf(onPostgres)(
  "a contended writer returns the SQLite code as a typed refusal",
  () => {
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
        .query(
          "SELECT applied_seq FROM partition_head WHERE p='tracker:tracker'",
        )
        .get(),
    ).toEqual({ applied_seq: 0 });
  },
);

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
  expect(store.acknowledgeHostFeed(host, ack)).toEqual({
    ok: false,
    code: "invalid-cursor",
  });
  const verified = (cursor: string) => ({
    ...host,
    recoveryEpoch: 0,
    streamSeq: cursor === ack.payload.cursor ? 3 : 1,
  });
  expect(store.acknowledgeHostFeed(host, ack, verified)).toEqual(accepted);
  expect(
    store.acknowledgeHostFeed(
      host,
      {
        ...ack,
        payload: { streamSeq: 1, cursor: "b".repeat(32) },
      },
      verified,
    ),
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
  ownerEnrollment(f.db, grant);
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
  let invalidTargetError: unknown;
  try {
    store.claimWork(claimInput("stored"));
  } catch (error) {
    invalidTargetError = error;
  }
  expect(invalidTargetError).toBeInstanceOf(HubStorageError);
  expect(invalidTargetError).toMatchObject({
    name: "HubStorageError",
    code: "invalid-database",
    message: "invalid stored Hub work offer",
  });

  for (const partition of [
    "work",
    "directory",
    "host:runner",
    "repo:",
    "tracker:",
  ]) {
    const nonSource = {
      version: 1,
      targets: [
        {
          kind: "branch",
          id: JSON.stringify([
            branch.sourceInstanceId,
            branch.repositoryId,
            branch.ref,
          ]),
        },
      ],
      inputs: [{ partition, target: position.target, watermark: 1 }],
    };
    f.db
      .query("UPDATE offer SET payload=? WHERE offer_id='stored'")
      .run(JSON.stringify(nonSource));
    let nonSourceError: unknown;
    try {
      store.claimWork(claimInput("stored"));
    } catch (error) {
      nonSourceError = error;
    }
    expect(nonSourceError).toBeInstanceOf(HubStorageError);
    expect(nonSourceError).toMatchObject({
      name: "HubStorageError",
      code: "invalid-database",
      message: "invalid stored Hub work offer",
    });
  }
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
  // Two on PostgreSQL: hub-postgres-store.test.ts.
  test.skipIf(onPostgres)(
    `one of two independent writers wins the ${target.kind} claim`,
    async () => {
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
      expect(await Promise.all([a.line(), b.line()])).toEqual([
        "ready",
        "ready",
      ]);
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
      const outcomes = (await Promise.all([a.line(), b.line()])).map(
        (line) => JSON.parse(line) as Decision,
      );
      expect(outcomes).toContainEqual(accepted);
      // A scheduled-out writer can hold the SQLite lock past the loser's busy
      // timeout. Both children have exited, so retry that same losing claim
      // against the committed winner to check the exclusive target itself.
      const settled = outcomes.map((decision, index) => {
        if (!decision.ok && decision.code === "busy") {
          return store.claimWork(claimInput(index === 0 ? "a" : "b"));
        }
        return decision;
      });
      expect(settled).toContainEqual({
        ok: false,
        code: "exclusive-target-conflict",
      });
      expect(store.partitionHead("work")?.sequence).toBe(before + 1);
      expect(
        f.db.query("SELECT resource_kind FROM exclusive_target").values(),
      ).toEqual([[target.kind]]);
      expect(f.db.query("SELECT count(*) FROM attempt").values()).toEqual([
        [1],
      ]);
      expect(
        f.db.query("SELECT sum(remaining) FROM work_order").values(),
      ).toEqual([[1]]);
    },
    10_000,
  );
}
