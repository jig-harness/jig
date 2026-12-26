// The write-ahead log of the database, before a program folds it.
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBackup } from "../backup.ts";
import { connect, settleLog } from "../connection.ts";
import { databaseOf } from "../database.ts";
import { openSqliteStore } from "../recover.ts";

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
    expect(() => settleLog(databasePath, 50)).toThrow("locked");
    expect(() => connect(config)).toThrow("locked");
    // A backup beside a Hub that serves only reads.
    await writeBackup(config, `${databasePath}.backup`, async () => undefined);
    expect(written(log)).toBe(before);
    store.rollback();
    const bytes = readFileSync(log);
    settleLog(databasePath);
    expect(written(log)).toBeGreaterThan(before);
    expect(readFileSync(log).equals(bytes)).toBe(true);
    expect(readFileSync(databasePath).equals(main)).toBe(true);
    store.close();
  }),
);
