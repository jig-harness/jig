import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../recovery-log/sqlite.ts";
import { connect } from "../connection.ts";
import { databaseOf } from "../database.ts";
import { openSqliteStore } from "../recover.ts";

function inFolder(work: (path: string) => void | Promise<void>) {
  return async () => {
    const folder = mkdtempSync(join(tmpdir(), "hub-busy-start-"));
    chmodSync(folder, 0o700);
    try {
      await work(join(folder, "store.sqlite"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
}

/** Lock the whole file, as the last connection does while it closes. With a
 * write-ahead log that needs every other connection gone, and one that was
 * closed stays until its statements are collected. */
function hold(path: string): Disposable {
  Bun.gc(true);
  const db = new Database(path, { readwrite: true });
  db.run("PRAGMA locking_mode=EXCLUSIVE");
  db.run("BEGIN EXCLUSIVE");
  return {
    [Symbol.dispose]() {
      db.run("ROLLBACK");
      db.close(true);
    },
  };
}

function sqliteCode(error: unknown): string | undefined {
  let code: string | undefined;
  for (let at = error; at instanceof Error; at = at.cause)
    if ("code" in at && typeof at.code === "string") code = at.code;
  return code;
}

/** How long `read` waited for the lock before it gave up. */
async function waited(read: () => unknown): Promise<number> {
  const startedAtMs = performance.now();
  let refusal: unknown;
  try {
    await read();
  } catch (error) {
    refusal = error;
  }
  expect(sqliteCode(refusal)).toStartWith("SQLITE_BUSY");
  return performance.now() - startedAtMs;
}

// A read that does not wait gives up within a few milliseconds. A slow machine
// only makes a wait longer.
const WAITED_MS = 1_200;
// Longer than a statement waits.
const OPEN_WAIT_MS = 1_300;

const configOf = (databasePath: string) => ({
  openWaitMs: OPEN_WAIT_MS,
  databasePath,
  instance: {
    instanceId: "hub",
    generation: 1,
    manifestDigest: `sha256:${"0".repeat(64)}`,
  },
});

test(
  "every read of a start waits for a program that is closing the database",
  inFolder(async (databasePath) => {
    const config = configOf(databasePath);
    const database = databaseOf(config);
    await database.provision();
    {
      using _held = hold(databasePath);
      for (const read of [
        database.isCopy,
        database.isProvisioned,
        database.verify,
        database.lastFence,
        () => connect(config),
        () => openSqliteStore(config)(1, "reconcile"),
      ])
        expect(await waited(read)).toBeGreaterThan(WAITED_MS);
    }
    expect(await database.isProvisioned()).toBe(true);
    const { sqlite } = connect(config);
    expect(sqlite.query("PRAGMA busy_timeout").values()).toEqual([[1000n]]);
    sqlite.close();
  }),
  30_000,
);

test(
  "a start waits for a program that is closing the recovery log",
  inFolder(async (path) => {
    createSqliteRecoveryLog(path, "hub");
    {
      using _held = hold(path);
      expect(await waited(() => openSqliteRecoveryLog(path))).toBeGreaterThan(
        WAITED_MS,
      );
    }
    openSqliteRecoveryLog(path)[Symbol.dispose]();
  }),
  30_000,
);

test(
  "every read of a rehearsal waits for a program that is closing the database",
  inFolder(async (databasePath) => {
    const database = databaseOf(configOf(databasePath));
    await database.provision();
    const logPath = `${databasePath}-recovery`;
    createSqliteRecoveryLog(logPath, "hub");
    using log = openSqliteRecoveryLog(logPath);
    using coordinator = openSqliteRecoveryCoordinator(logPath);
    const current = await coordinator.readCoordinator("hub");
    if (!current.ok) throw new Error(current.code);
    // The database misses this partition, so the rehearsal needs a copy.
    const added = await log.addPartition(current.value, 'repo:["org","repo"]');
    expect(added.ok).toBe(true);
    const failures: unknown[] = [];
    const rehearse = (own: typeof log) =>
      database.rehearse({
        log: own,
        coordinator,
        expectedFence: current.value,
        reason: "reconcile",
        onFailure: (error) => failures.push(error),
      });
    const waitedFor = (own: typeof log) =>
      waited(async () => {
        expect(await rehearse(own)).toMatchObject({ code: "unavailable" });
        throw failures.pop();
      });
    {
      using _held = hold(databasePath);
      expect(await waitedFor(log)).toBeGreaterThan(WAITED_MS);
    }
    // The lock comes after the last read of the log, before the copy.
    using late = new DisposableStack();
    expect(
      await waitedFor({
        ...log,
        async readPurgeMarkers(fence) {
          const markers = await log.readPurgeMarkers(fence);
          late.use(hold(databasePath));
          return markers;
        },
      }),
    ).toBeGreaterThan(WAITED_MS);
    late.dispose();
    expect(await rehearse(log)).toMatchObject({ ok: true });
  }),
  30_000,
);
