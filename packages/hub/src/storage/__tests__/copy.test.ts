// Scope: a backup's copy beside a Hub that serves: whole, paced, and nothing left of one that does not end.
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBackup } from "../backup.ts";
import { contention, DamagedDatabase, storageFailure } from "../connection.ts";
import { copyPaced, ShortDisk } from "../copy.ts";
import { databaseOf } from "../database.ts";
import { disk } from "../disk-flush.ts";
import { backUpUntil } from "./backup-process.ts";

const MIB = 1024 * 1024;
const STEP = 4 * MIB;
const fast = { bytesPerSecond: 100_000 * MIB };

const folders: string[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

/** A provisioned database of a bit more than five steps. */
async function openHub() {
  const folder = mkdtempSync(join(tmpdir(), "hub-copy-"));
  folders.push(folder);
  const config = {
    databasePath: join(folder, "hub.sqlite"),
    instance: {
      instanceId: "hub",
      generation: 1,
      manifestDigest: `sha256:${"0".repeat(64)}`,
    },
  };
  await databaseOf(config).provision();
  const sqlite = new Database(config.databasePath, { readwrite: true });
  sqlite.run("PRAGMA journal_mode=WAL");
  sqlite.run("CREATE TABLE filler(id INTEGER PRIMARY KEY, body BLOB)");
  const add = () =>
    sqlite.run("INSERT INTO filler(body) VALUES (randomblob(?))", [MIB]);
  for (let count = 0; count < 21; count += 1) add();
  const out = join(folder, "out");
  mkdirSync(out);
  return { config, sqlite, add, out, target: join(out, "backup.sqlite") };
}

/** Do something before a copy and at each of its steps, with as much room as it
 * answers. */
function atEachStep(act: (step: number) => number | undefined) {
  let step = 0;
  const spy = spyOn(disk, "free").mockImplementation(() => {
    step += 1;
    return act(step) ?? Number.MAX_SAFE_INTEGER;
  });
  spies.push(spy);
  return () => step;
}

/** The same size with the schema of a Hub, which a backup requires. */
async function openBackedUp() {
  const hub = await openHub();
  hub.sqlite.run("DROP TABLE filler");
  return hub;
}

const accepted = async () => undefined;

const rows = (sqlite: Database) =>
  sqlite
    .query<{ id: number; body: Uint8Array }, []>(
      "SELECT id, body FROM filler ORDER BY id",
    )
    .all()
    .map(({ id, body }) => `${id} ${Bun.hash(body)}`);

test("a copy beside a Hub that commits at every step does not begin again and holds the state of its start", async () => {
  const { config, sqlite, add, target } = await openHub();
  using _sqlite = sqlite;
  const before = rows(sqlite);
  // A copy that begins again at each commit ends here instead of never.
  const steps = atEachStep((step) => {
    add();
    return step > 20 ? 0 : undefined;
  });
  await copyPaced(config.databasePath, target, fast);
  expect(steps()).toBe(6);
  // One file by itself, as `VACUUM INTO` made it: no log belongs beside it.
  expect([...readFileSync(target).subarray(18, 20)]).toEqual([1, 1]);
  using copy = new Database(target, { readonly: true });
  expect(copy.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
  expect(rows(copy)).toEqual(before);
  expect(rows(sqlite)).toHaveLength(before.length + 6);
});

test("a copy keeps to its rate, and the disk has each step before the next is written", async () => {
  const { config, sqlite, target } = await openHub();
  using _sqlite = sqlite;
  const steps = atEachStep(() => undefined);
  const settled = spyOn(disk, "settle");
  spies.push(settled);
  const began = performance.now();
  await copyPaced(config.databasePath, target, { bytesPerSecond: 10 * STEP });
  expect(performance.now() - began).toBeGreaterThanOrEqual(5 * 95);
  expect(settled).toHaveBeenCalledTimes(steps() - 1);
});

test("a copy ends before the disk is full, leaves nothing and the next one works", async () => {
  const { config, sqlite, out, target } = await openBackedUp();
  using _sqlite = sqlite;
  const size = 21 * MIB;
  const steps = atEachStep((step) =>
    step === 3 ? size - 3 * STEP + 200 * MIB : size + 300 * MIB,
  );
  const refused = writeBackup(config, target, accepted);
  await expect(refused).rejects.toBeInstanceOf(ShortDisk);
  expect(steps()).toBe(3);
  expect(readdirSync(out)).toEqual([]);
  await writeBackup(config, target, accepted);
  expect(readdirSync(out)).toEqual(["backup.sqlite"]);
});

test("a copy smaller than one step needs the room that stays free too", async () => {
  const { config, sqlite, out, target } = await openBackedUp();
  sqlite.run("VACUUM");
  sqlite.close();
  const steps = atEachStep((step) => (step === 1 ? 256 * MIB : undefined));
  const refused = writeBackup(config, target, accepted);
  await expect(refused).rejects.toBeInstanceOf(ShortDisk);
  expect(steps()).toBe(1);
  expect(readdirSync(out)).toEqual([]);
  await writeBackup(config, target, accepted);
});

test("a database that another program locks is busy, and a damaged one is damaged", async () => {
  const { config, sqlite, out, target } = await openBackedUp();
  const caught = (path: string, name: string) =>
    copyPaced(path, join(out, name), fast, 20).then(
      () => undefined,
      (error: unknown) => error,
    );
  sqlite.run("PRAGMA locking_mode=EXCLUSIVE");
  sqlite.run("BEGIN EXCLUSIVE");
  const busy = await caught(config.databasePath, "busy");
  expect(contention(busy)).toBeDefined();
  // A backup wraps what stopped its copy, and is tried again only when busy.
  expect(contention(storageFailure(busy))).toBeDefined();
  sqlite.close();
  await Bun.write(target, "no database ".repeat(1000));
  expect(storageFailure(await caught(target, "damaged"))).toBeInstanceOf(
    DamagedDatabase,
  );
});

test.each([1, 3, 5, 6])(
  "a backup killed at point %i leaves no backup, and the next one works and removes what it left",
  async (point) => {
    const { config, sqlite, out, target } = await openBackedUp();
    using _sqlite = sqlite;
    await using working = backUpUntil(config, target, point);
    const { value } = await working.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("there\n");
    const left = readdirSync(out);
    expect(left).toHaveLength(1);
    // A backup that still works keeps its files.
    const other = join(out, "other.sqlite");
    await writeBackup(config, other, accepted);
    expect(readdirSync(out).sort()).toEqual([...left, "other.sqlite"].sort());
    working.kill("SIGKILL");
    await working.exited;
    expect(existsSync(target)).toBe(false);
    await writeBackup(config, target, accepted);
    expect(readdirSync(out).sort()).toEqual(["backup.sqlite", "other.sqlite"]);
  },
);
