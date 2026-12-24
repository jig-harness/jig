import { SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, closeSync, openSync, statSync, writeSync } from "node:fs";
import {
  connect,
  gatedWriter,
} from "../../packages/hub/src/storage/connection.ts";
import {
  HubStorageError,
  openHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  assignment,
  claimInput,
  fixture,
  grant,
  host,
  offer,
  ownerEnrollment,
  observation,
  propagate,
  sourcePosition,
  trusted,
  onPostgres,
} from "./hub-storage-fixture.ts";
import {
  hold,
  offerToRunner,
  open,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

test.skipIf(onPostgres)(
  "wraps non-contention SQLite constraint, read-only, corrupt and closed-connection failures as HubStorageError",
  () => {
    using f = fixture();
    using store = openHubStorage(f.config);
    f.db.exec(`CREATE TRIGGER fail_constraint BEFORE INSERT ON control_request
    BEGIN SELECT RAISE(ABORT, 'constraint check failed'); END`);
    let constraintError: unknown;
    try {
      store.recordWorkControl({
        requestId: "req-1",
        target: "work-1",
        action: "hold",
        actor: "admin",
        revision: 1,
      });
    } catch (error) {
      constraintError = error;
    }
    expect(constraintError).toBeInstanceOf(HubStorageError);
    expect(constraintError).toMatchObject({
      name: "HubStorageError",
      code: "storage-error",
    });
    expect((constraintError as HubStorageError).cause).toBeInstanceOf(
      SQLiteError,
    );
    expect((constraintError as HubStorageError).cause).toHaveProperty(
      "message",
      "constraint check failed",
    );
    f.db.exec("DROP TRIGGER fail_constraint");

    // Force a read-only write failure (SQLITE_READONLY) on a gated writer.
    {
      const { db, sqlite } = connect(f.config);
      using connection = sqlite;
      connection.exec("PRAGMA query_only=ON");
      const write = gatedWriter(db);
      let readonlyError: unknown;
      try {
        write("work", [], () => accepted);
      } catch (error) {
        readonlyError = error;
      }
      expect(readonlyError).toBeInstanceOf(HubStorageError);
      expect(readonlyError).toMatchObject({
        name: "HubStorageError",
        code: "storage-error",
      });
      expect((readonlyError as HubStorageError).cause).toBeInstanceOf(
        SQLiteError,
      );
      expect((readonlyError as HubStorageError).cause).toMatchObject({
        code: "SQLITE_READONLY",
      });
    }

    // Corrupting uncached pages in place reports SQLITE_CORRUPT as invalid-database.
    {
      using corruptFixture = fixture();
      using corruptStore = openHubStorage(corruptFixture.config);
      for (let i = 0; i < 40; i += 1)
        corruptFixture.db
          .query(
            "INSERT INTO control_request VALUES ('work',?,?,'hold','admin',1,?,NULL)",
          )
          .run(`r-${i}`, `t-${i}`, "x".repeat(400));
      corruptFixture.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const size = statSync(corruptFixture.config.databasePath).size;
      const fd = openSync(corruptFixture.config.databasePath, "r+");
      try {
        writeSync(fd, Buffer.alloc(8192, 0xff), 0, 8192, size - 8192);
      } finally {
        closeSync(fd);
      }
      let corruptError: unknown;
      try {
        corruptStore.recordWorkControl({
          requestId: "r-39",
          target: "t-39",
          action: "hold",
          actor: "admin",
          revision: 1,
        });
      } catch (error) {
        corruptError = error;
      }
      expect(corruptError).toBeInstanceOf(HubStorageError);
      expect(corruptError).toMatchObject({
        name: "HubStorageError",
        code: "invalid-database",
      });
      expect((corruptError as HubStorageError).cause).toBeInstanceOf(
        SQLiteError,
      );
      expect((corruptError as HubStorageError).cause).toMatchObject({
        code: "SQLITE_CORRUPT",
      });
    }

    // Corrupt stored delivery JSON reports invalid-database rather than SyntaxError.
    {
      const delivery = {
        partition: "tracker:tracker",
        target: '[null,"item"]',
        receivedAtMs: 100,
        bodyDigest: `sha256:${"a".repeat(64)}`,
        authenticatedIdentity: "corrupt-delivery",
      };
      expect(store.recordWebhookDelivery(delivery)).toEqual(accepted);
      f.db.exec(
        "UPDATE event_record SET body='{' WHERE family='delivery' AND entity='corrupt-delivery'",
      );
      let deliveryError: unknown;
      try {
        store.recordWebhookDelivery(delivery);
      } catch (error) {
        deliveryError = error;
      }
      expect(deliveryError).toBeInstanceOf(HubStorageError);
      expect(deliveryError).toMatchObject({
        name: "HubStorageError",
        code: "invalid-database",
        message: "invalid stored Hub delivery event",
      });
      expect((deliveryError as HubStorageError).cause).toBeInstanceOf(
        SyntaxError,
      );
    }

    // Closed connection failures on reads and claim pre-reads also wrap cleanly.
    const closedStore = openHubStorage(f.config);
    closedStore[Symbol.dispose]();
    for (const op of [
      () => closedStore.partitionHead("work"),
      () => closedStore.pendingDirectoryGrants("work"),
      () => closedStore.outstandingDirectoryGrants("runner", 1),
      () => closedStore.nextSourceInvalidation("tracker:tracker"),
      () => closedStore.claimWork(claimInput("missing")),
    ]) {
      let closedError: unknown;
      try {
        op();
      } catch (error) {
        closedError = error;
      }
      expect(closedError).toBeInstanceOf(HubStorageError);
      expect(closedError).toMatchObject({
        name: "HubStorageError",
        code: "storage-error",
      });
      expect((closedError as HubStorageError).cause).toBeInstanceOf(Error);
    }
  },
);

const unixPermissions =
  process.platform !== "win32" && process.getuid?.() !== 0;

// Opening a read-only database is an operational failure, not damage.
test.skipIf(!unixPermissions || onPostgres)(
  "reports opening a read-only database as storage-error",
  () => {
    using readonlyFixture = fixture();
    chmodSync(readonlyFixture.config.databasePath, 0o444);
    chmodSync(readonlyFixture.dir, 0o555);
    try {
      let readonlyOpen: unknown;
      try {
        openHubStorage(readonlyFixture.config);
      } catch (error) {
        readonlyOpen = error;
      }
      expect(readonlyOpen).toBeInstanceOf(HubStorageError);
      expect(readonlyOpen).toMatchObject({
        name: "HubStorageError",
        code: "storage-error",
      });
      expect((readonlyOpen as HubStorageError).cause).toBeInstanceOf(
        SQLiteError,
      );
      expect((readonlyOpen as HubStorageError).cause).toMatchObject({
        code: "SQLITE_READONLY",
      });
    } finally {
      chmodSync(readonlyFixture.dir, 0o755);
      chmodSync(readonlyFixture.config.databasePath, 0o644);
    }
  },
);

test("reports invalid stored rows as invalid-database on reads", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
  const expectInvalidDatabase = (read: () => unknown) => {
    let error: unknown;
    try {
      read();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HubStorageError);
    expect(error).toMatchObject({
      name: "HubStorageError",
      code: "invalid-database",
    });
  };

  f.db.exec("UPDATE propagation SET subject='' WHERE destination='work'");
  expectInvalidDatabase(() => store.pendingDirectoryGrants("work"));
  f.db.exec("UPDATE propagation SET subject='runner' WHERE destination='work'");

  f.db.exec(
    "UPDATE propagation SET destination='' WHERE destination='host:runner'",
  );
  expectInvalidDatabase(() => store.outstandingDirectoryGrants("runner", 1));
  f.db.exec(
    "UPDATE propagation SET destination='host:runner' WHERE destination=''",
  );

  expect(
    store.recordSourceObservation({ ...trusted, kind: "tracker", observation }),
  ).toEqual(accepted);
  f.db.exec("UPDATE invalidation SET target='' WHERE p='tracker:tracker'");
  expectInvalidDatabase(() => store.nextSourceInvalidation("tracker:tracker"));
  f.db.exec(
    `UPDATE invalidation SET target='[null,"item"]' WHERE p='tracker:tracker'`,
  );

  f.db.exec(
    "UPDATE partition_head SET applied_seq=9007199254740993 WHERE p='work'",
  );
  expectInvalidDatabase(() => store.partitionHead("work"));
  f.db.exec("UPDATE partition_head SET applied_seq=0 WHERE p='work'");
});

test("acquires owner generation 2 only after the drain margin and former owner attempts end", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const longGrant = { ...grant, expiresAtMs: 200_000 };
  expect(store.recordDirectoryGrant(longGrant)).toEqual(accepted);
  propagate(store, "work");
  const successor = {
    hostId: "successor",
    boot: "boot-2",
    grantRevision: 1,
    nowMs: 60_300,
  };
  f.db.exec(
    "INSERT INTO partition_head VALUES ('host:successor','host',0,NULL,NULL)",
  );
  expect(
    store.recordDirectoryGrant({
      ...longGrant,
      subject: successor.hostId,
      incarnation: successor.boot,
      destinations: ["work", "host:successor"],
    }),
  ).toEqual(accepted);
  expect(
    store.applyDirectoryGrant({
      subject: successor.hostId,
      revision: 1,
      destination: "work",
    }),
  ).toEqual(accepted);
  expect(
    store.confirmDirectoryGrant(
      { subject: successor.hostId, revision: 1, destination: "work" },
      110,
    ),
  ).toEqual(accepted);

  ownerEnrollment(f.db, longGrant);
  ownerEnrollment(f.db, {
    ...longGrant,
    subject: successor.hostId,
    incarnation: successor.boot,
  });
  const gen1 = {
    ...host,
    repository: "repository",
    leaseId: "owner-1",
    expiresAtMs: 300,
  };
  expect(store.acquireOwnerLease(gen1)).toEqual(accepted);
  expect(
    f.db.query("SELECT generation, lease_id FROM owner_lease").get(),
  ).toEqual({ generation: 1, lease_id: "owner-1" });

  // Before the 60-second drain window closes, takeover is refused even with
  // no former-owner attempt active.
  expect(
    store.acquireOwnerLease({
      ...successor,
      repository: "repository",
      leaseId: "owner-2",
      nowMs: 60_299,
      expiresAtMs: 70_000,
    }),
  ).toEqual({ ok: false, code: "lease-unavailable" });

  // Give the former owner an active attempt (even on another work target).
  const position = sourcePosition(store);
  expect(offer(store, "other-repo-work", position, assignment)).toEqual(
    accepted,
  );
  expect(store.claimWork(claimInput("other-repo-work"))).toEqual(accepted);

  // After the drain window closes, a non-terminal attempt by the former
  // (host_id, boot) still blocks takeover for both a successor and itself.
  expect(
    store.acquireOwnerLease({
      ...successor,
      repository: "repository",
      leaseId: "owner-2",
      nowMs: 60_300,
      expiresAtMs: 70_000,
    }),
  ).toEqual({ ok: false, code: "lease-unavailable" });
  expect(
    store.acquireOwnerLease({
      ...host,
      repository: "repository",
      leaseId: "owner-2-self",
      nowMs: 60_300,
      expiresAtMs: 70_000,
    }),
  ).toEqual({ ok: false, code: "lease-unavailable" });

  // Once the former owner's attempts reach a terminal state, generation 2 is
  // acquired even if another host holds an active attempt.
  f.db.exec(
    "UPDATE attempt SET terminal='completed' WHERE p='work' AND host_id='runner' AND boot='boot'",
  );
  f.db.exec(
    `INSERT INTO work_order VALUES ('work','other-host-work','other-host-work',1,1,NULL,0,'{}');
     INSERT INTO attempt VALUES ('work','other-host-work',1,'third-host','boot-3',1,'lease-third',90000,NULL,NULL,NULL,100)`,
  );
  expect(
    store.acquireOwnerLease({
      ...successor,
      repository: "repository",
      leaseId: "owner-2",
      nowMs: 60_300,
      expiresAtMs: 70_000,
    }),
  ).toEqual(accepted);
  expect(
    f.db
      .query(
        "SELECT generation, lease_id, host_id, boot, released_ms FROM owner_lease WHERE p='work' AND repo='repository'",
      )
      .get(),
  ).toEqual({
    generation: 2,
    lease_id: "owner-2",
    host_id: "successor",
    boot: "boot-2",
    released_ms: null,
  });

  // Explicit release also starts the 60-second drain window and advances to generation 3.
  f.db.exec(
    "UPDATE owner_lease SET released_ms=65000 WHERE p='work' AND repo='repository'",
  );
  expect(
    store.acquireOwnerLease({
      ...host,
      repository: "repository",
      leaseId: "owner-3",
      nowMs: 124_999,
      expiresAtMs: 140_000,
    }),
  ).toEqual({ ok: false, code: "lease-unavailable" });
  expect(
    store.acquireOwnerLease({
      ...host,
      repository: "repository",
      leaseId: "owner-3",
      nowMs: 125_000,
      expiresAtMs: 140_000,
    }),
  ).toEqual(accepted);
  expect(
    f.db
      .query(
        "SELECT generation, lease_id, host_id, released_ms FROM owner_lease WHERE p='work' AND repo='repository'",
      )
      .get(),
  ).toEqual({
    generation: 3,
    lease_id: "owner-3",
    host_id: "runner",
    released_ms: null,
  });
});

test("the recovery coordinator reports driver failures and damaged records with the same codes", async () => {
  using f = recoveryFixture();
  const hub = await open(f);
  const failed = async (run: () => unknown) => {
    let error: unknown;
    try {
      await run();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HubStorageError);
    return error as HubStorageError;
  };

  f.db.exec(`CREATE TRIGGER fail_control BEFORE INSERT ON control_request
    BEGIN SELECT RAISE(ABORT, 'constraint check failed'); END`);
  const refused = await failed(() => hub.recordWorkControl(hold("first")));
  expect(refused.code).toBe("storage-error");
  expect(refused.cause).toBeInstanceOf(onPostgres ? Error : SQLiteError);
  f.db.exec("DROP TRIGGER fail_control");
  // Nothing reached the recovery log, so the coordinator keeps serving.
  expect(await hub.recordWorkControl(hold("first"))).toEqual(accepted);

  const claim = await offerToRunner(hub);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  f.db.exec(
    `UPDATE replay SET outcome=replace(outcome,'"attempt":1','"attempt":0') WHERE operation='OP-HOST-04'`,
  );
  expect((await failed(() => hub.claimWork(claim))).code).toBe(
    "invalid-database",
  );

  hub[Symbol.dispose]();
  for (const read of [
    () => hub.burnTip("runner", "boot"),
    () => hub.effectStatus("missing"),
    () => hub.signReservation("missing", () => undefined),
  ])
    expect((await failed(read)).code).toBe("storage-error");
});
