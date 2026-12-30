// The write-ahead log of the database, before a program folds it.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeBackup } from "../backup.ts";
import { connect } from "../connection.ts";
import { databaseOf } from "../database.ts";
import { DatabaseServing, provision, runAlone } from "../program.ts";
import { withoutTopics } from "../schema.ts";
import { openSqliteStore } from "../recover.ts";
import * as readers from "../sqlite-reader.ts";
import { HUB_SCHEMA_VERSION } from "../version.ts";

const configOf = (databasePath: string) => ({
  databasePath,
  openWaitMs: 50,
  instance: {
    instanceId: "hub",
    generation: 1,
    manifestDigest: `sha256:${"0".repeat(64)}`,
  },
});

function onDatabase(
  work: (config: ReturnType<typeof configOf>) => void | Promise<void>,
) {
  return async () => {
    const folder = mkdtempSync(join(tmpdir(), "hub-settle-log-"));
    chmodSync(folder, 0o700);
    try {
      const config = configOf(join(folder, "hub.sqlite"));
      await databaseOf(config).provision();
      await work(config);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
}

/** When a file was last written, which a rewrite of the same bytes moves. */
const written = (path: string) => statSync(path, { bigint: true }).mtimeNs;

/** Leave a commit in the log, as a Hub that was killed does. */
function serveUntilCommit(config: ReturnType<typeof configOf>) {
  const store = openSqliteStore(config)(1, "reconcile");
  if (store instanceof Promise) throw new Error("A file opens at once");
  for (let commits = 0; commits < 2; commits += 1) {
    store.begin();
    store.run.commit();
  }
  return store;
}

test(
  "a store that closes leaves its log to the next start, also when nobody read from it",
  onDatabase((config) => {
    const { databasePath } = config;
    const store = serveUntilCommit(config);
    const main = readFileSync(databasePath);
    store.close();
    expect(readFileSync(databasePath).equals(main)).toBe(true);
    expect(statSync(`${databasePath}-wal`).size).toBeGreaterThan(0);
  }),
);

test(
  "the log is written again only while no other program can write to it",
  onDatabase(async (config) => {
    const { databasePath } = config;
    const log = `${databasePath}-wal`;
    const store = serveUntilCommit(config);
    const main = readFileSync(databasePath);
    const before = written(log);
    store.begin();
    expect(() => connect(config)).toThrow("locked");
    // A backup beside a Hub that serves only reads.
    await writeBackup(config, `${databasePath}.backup`, async () => undefined);
    expect(written(log)).toBe(before);
    store.rollback();
    const bytes = readFileSync(log);
    connect(config).sqlite.close();
    expect(written(log)).toBeGreaterThan(before);
    expect(readFileSync(log).equals(bytes)).toBe(true);
    expect(readFileSync(databasePath).equals(main)).toBe(true);
    store.close();
  }),
);

test(
  "a start beside a program that writes waits for it, also when the log is still empty",
  onDatabase((config) => {
    using other = new Database(config.databasePath, { readwrite: true });
    other.run("BEGIN IMMEDIATE");
    expect(statSync(`${config.databasePath}-wal`).size).toBe(0);
    expect(() => connect(config)).toThrow("locked");
    other.run("ROLLBACK");
    connect(config).sqlite.close();
  }),
);

test(
  "a store that cannot fold its log at the start leaves the log to the next one",
  onDatabase((config) => {
    const { databasePath } = config;
    serveUntilCommit(config).close();
    const main = readFileSync(databasePath);
    const log = readFileSync(`${databasePath}-wal`);
    // Another program's flush failed after this start wrote the log again.
    // Linux tells this connection once, and its next flush succeeds.
    const { query } = Database.prototype;
    const asked = spyOn(Database.prototype, "query").mockImplementation(
      function (this: Database, sql: string) {
        if (!sql.startsWith("PRAGMA wal_checkpoint"))
          return query.call(this, sql);
        // No connection that waits to be collected may stay open by chance.
        Bun.gc(true);
        throw new Error("disk I/O error");
      } as typeof query,
    );
    try {
      expect(() => openSqliteStore(config)(2, "reconcile")).toThrow(
        "disk I/O error",
      );
    } finally {
      asked.mockRestore();
    }
    expect(readFileSync(databasePath).equals(main)).toBe(true);
    expect(readFileSync(`${databasePath}-wal`).equals(log)).toBe(true);
  }),
);

test(
  "a store that cannot open closes its reading connection too",
  onDatabase((config) => {
    const opened = spyOn(readers, "openSqlite");
    const added = spyOn(Database.prototype, "function").mockImplementation(
      () => {
        throw new Error("out of memory");
      },
    );
    try {
      expect(() => openSqliteStore(config)(1, "reconcile")).toThrow(
        "out of memory",
      );
      expect(opened).toHaveBeenCalledTimes(1);
      const reader = opened.mock.results[0]?.value as Database;
      expect(() => reader.run("SELECT 1")).toThrow("closed");
    } finally {
      added.mockRestore();
      opened.mockRestore();
    }
  }),
);

/** Make the log's last commit one of an earlier schema. */
function leaveEarlierSchema({ databasePath }: ReturnType<typeof configOf>) {
  using keeper = new Database(databasePath, { readonly: true });
  using look = keeper.prepare("SELECT 1 FROM sqlite_schema");
  look.get();
  using db = new Database(databasePath, { readwrite: true });
  db.run(`PRAGMA user_version=${HUB_SCHEMA_VERSION - 1}`);
}

// Root reads every directory.
test.skipIf(process.getuid?.() === 0).each(["a start", "an upgrade"])(
  "a log that cannot be made durable is not folded by %s, also when nobody else has the database open",
  (what) =>
    onDatabase((config) => {
      const { databasePath } = config;
      serveUntilCommit(config).close();
      if (what === "an upgrade") leaveEarlierSchema(config);
      // A closed connection stays until its statements are collected.
      Bun.gc(true);
      const main = readFileSync(databasePath);
      const log = readFileSync(`${databasePath}-wal`);
      const folder = dirname(databasePath);
      // SQLite works here, but nobody can flush the name of the log.
      chmodSync(folder, 0o300);
      try {
        expect(() =>
          what === "an upgrade" ? provision(config) : connect(config),
        ).toThrow("The disk did not take");
      } finally {
        chmodSync(folder, 0o700);
      }
      expect(readFileSync(databasePath).equals(main)).toBe(true);
      expect(readFileSync(`${databasePath}-wal`).equals(log)).toBe(true);
    })(),
);

test(
  "provision refuses a SQLite schema upgrade while a Hub holds the database open and succeeds after it closes",
  onDatabase((config) => {
    const { databasePath } = config;
    // Step down to schema 13, then hold WAL connections open like a serving Hub.
    runAlone(databasePath, (db) => {
      expect(withoutTopics(db)).toBeUndefined();
    });
    const holder = new Database(databasePath, { readwrite: true });
    const reader = new Database(databasePath, { readonly: true });
    try {
      reader.query("SELECT 1 FROM main.sqlite_schema").get();
      holder.run("INSERT INTO database_origin VALUES (1,1,0,0,0)");
      const beforeMain = readFileSync(databasePath);
      const beforeWal = readFileSync(`${databasePath}-wal`);
      const beforeVer = Number(
        reader.query("PRAGMA main.user_version").values()[0]?.[0],
      );
      expect(beforeVer).toBe(HUB_SCHEMA_VERSION - 1);

      let thrown: unknown;
      try {
        provision(config);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DatabaseServing);
      expect((thrown as DatabaseServing).engine).toBe("sqlite");
      expect(
        Number(reader.query("PRAGMA main.user_version").values()[0]?.[0]),
      ).toBe(HUB_SCHEMA_VERSION - 1);
      expect(readFileSync(databasePath).equals(beforeMain)).toBe(true);
      expect(readFileSync(`${databasePath}-wal`).equals(beforeWal)).toBe(true);
      // The serving handle stays usable without errors.
      holder.run("UPDATE database_origin SET commits=1 WHERE singleton=1");
    } finally {
      reader.close();
      holder.close();
    }
    // Once closed, the same provision command upgrades cleanly.
    provision(config);
    using check = new Database(databasePath, { readonly: true });
    expect(
      Number(check.query("PRAGMA main.user_version").values()[0]?.[0]),
    ).toBe(HUB_SCHEMA_VERSION);
  }),
);

test(
  "provision on an already-current SQLite database succeeds read-only while a Hub serves it",
  onDatabase((config) => {
    const store = serveUntilCommit(config);
    try {
      expect(() => provision(config)).not.toThrow();
    } finally {
      store.close();
    }
  }),
);

test(
  "runAlone holds its exclusive lock until commit so another program cannot read or write between the look and the change",
  onDatabase((config) => {
    const { databasePath } = config;
    runAlone(databasePath, (db) => {
      using intruder = new Database(databasePath, { readwrite: true });
      intruder.run("PRAGMA busy_timeout=0");
      expect(() => intruder.run("BEGIN IMMEDIATE")).toThrow("locked");
      expect(db.inTransaction).toBe(true);
    });
  }),
);
