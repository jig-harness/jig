import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import {
  admitCopy,
  StaleDatabaseLog,
} from "../../packages/hub/src/storage/backup.ts";
import {
  closeDatabase,
  commit,
  untouched,
} from "../../packages/hub/src/storage/origin.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { hubFiles, type Step } from "./hub-restore-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

const fixture = join(import.meta.dirname, "hub-restore-fixture.ts");

/** A provisioned Hub whose every start is a process of its own. */
function installation() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-restore-"));
  const { anchor, backup, storage } = hubFiles(dir);
  const { databasePath } = storage;
  provision(storage);
  const siblings = ["-wal", "-shm"].map((suffix) => databasePath + suffix);
  function life(reason: "reconcile" | "restore", steps: readonly Step[]) {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", fixture, dir, reason, ...steps],
      { timeout: 20_000 },
    );
    if (steps.includes("kill")) expectSpawnKilled(result, "killed Hub");
    else expectSpawnExit(result, 0, "Hub");
    return JSON.parse(result.stdout.toString());
  }
  return {
    dir,
    backup,
    storage,
    start: (...steps: Step[]) => life("reconcile", steps),
    restore: () => life("restore", []),
    /** Put the backup at the database path, as an operator could. */
    put(how: "over" | "new") {
      if (how === "new")
        for (const file of [databasePath, ...siblings])
          rmSync(file, { force: true });
      copyFileSync(backup, databasePath);
    },
    coordinator() {
      using db = new Database(anchor, { readonly: true });
      return db.query("SELECT * FROM coordinator").get();
    },
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const refused = { refused: "restore-required" };

test("a Hub that stopped or crashed starts again with the same epoch", () => {
  using hub = installation();
  const serving = { epoch: 0, quarantined: false };
  expect(hub.start("decide")).toEqual({ ...serving, decisions: 0 });
  expect(hub.start("decide", "kill")).toEqual({ ...serving, decisions: 1 });
  expect(hub.start("kill")).toEqual({ ...serving, decisions: 2 });
  // Provisioning again after a crash leaves the origin as it was.
  provision(hub.storage);
  expect(hub.start()).toEqual({ ...serving, decisions: 2 });
});

const ends: Step[][] = [[], ["kill"]];
const cases = ends.flatMap((end) =>
  ([[], ["decide"], ["partition"]] as Step[][]).flatMap((missed) =>
    (["over", "new"] as const).map(
      (how) => [how, end, missed] as [typeof how, Step[], Step[]],
    ),
  ),
);

test.each(cases)(
  "a backup put %s the database, after a stop %j and missing %j, needs the restore command",
  (how, end, missed) => {
    using hub = installation();
    hub.start("decide", "backup", ...missed, ...end);
    const before = hub.coordinator();
    hub.put(how);
    expect(hub.start()).toEqual(refused);
    expect(hub.start()).toEqual(refused);
    expect(hub.coordinator()).toEqual(before);
    const opened = {
      epoch: 1,
      quarantined: true,
      decisions: missed.includes("decide") ? 2 : 1,
      ...(missed.includes("partition") && { added: 0 }),
    };
    expect(hub.restore()).toEqual(opened);
    expect(hub.start()).toEqual(opened);
  },
  30_000,
);

test("a copy made by another program is refused without the mark of a backup", () => {
  using hub = installation();
  hub.start("decide");
  copyFileSync(hub.storage.databasePath, hub.backup);
  const before = hub.coordinator();
  hub.put("over");
  expect(hub.start()).toEqual(refused);
  hub.put("new");
  expect(hub.start()).toEqual(refused);
  expect(hub.coordinator()).toEqual(before);
  expect(hub.restore()).toMatchObject({ epoch: 1, quarantined: true });
});

test("a copy beside the log of a crashed database is never merged with it", () => {
  using hub = installation();
  hub.start("decide");
  copyFileSync(hub.storage.databasePath, hub.backup);
  hub.start("decide", "kill");
  hub.put("over");
  expect(hub.start()).toEqual(refused);
  expect(() => admitCopy(hub.storage)).toThrow(StaleDatabaseLog);
  hub.put("new");
  expect(hub.restore()).toMatchObject({ epoch: 1, decisions: 2 });
});

test("a whole volume that went back to an earlier run is refused", () => {
  using hub = installation();
  const { databasePath } = hub.storage;
  hub.start("decide");
  copyFileSync(databasePath, hub.backup);
  hub.start();
  hub.put("over");
  // The volume brings the matching stop record back with the database.
  closeDatabase(new Database(databasePath), databasePath, true);
  expect(untouched(databasePath)).toBe(true);
  expect(hub.start()).toEqual(refused);
});

test("a backup of another installation is refused before the fence moves", () => {
  using mine = installation();
  using other = installation();
  mine.start("decide");
  other.start("decide", "backup");
  const before = mine.coordinator();
  copyFileSync(other.backup, mine.backup);
  mine.put("new");
  expect(mine.restore()).toEqual({ refused: "recovery-unsafe" });
  expect(mine.start()).toEqual(refused);
  expect(mine.coordinator()).toEqual(before);
});

test("a lost database is rebuilt from the recovery log", () => {
  using hub = installation();
  const { databasePath } = hub.storage;
  hub.start("decide", "decide", "kill");
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(databasePath + suffix, { force: true });
  provision(hub.storage);
  expect(hub.start()).toEqual(refused);
  expect(hub.restore()).toEqual({ epoch: 1, quarantined: true, decisions: 2 });
});

test("a start refused by its log leaves a crashed database able to start", async () => {
  using hub = installation();
  hub.start("decide", "kill");
  const before = hub.coordinator();
  {
    using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
    const log = {
      ...port,
      readPartitions: async () => ({ ok: false, code: "unavailable" }) as const,
    };
    await expect(
      recoverAuthority(
        { log, coordinator: port },
        hub.storage,
        createSystemClock(),
        "reconcile",
      ),
    ).rejects.toThrow("recovery-unavailable");
  }
  expect(hub.coordinator()).toEqual(before);
  expect(hub.start()).toMatchObject({ epoch: 0, decisions: 1 });
});

test("a Hub that crashed on a checkpoint by a request nonce starts again", () => {
  using hub = installation();
  hub.start("decide", "nonces", "kill");
  expect(hub.start()).toMatchObject({ epoch: 0, decisions: 1 });
}, 30_000);

test("a checkpoint inside a commit does not look like a replaced file", () => {
  using hub = installation();
  const { databasePath } = hub.storage;
  hub.start();
  using db = new Database(databasePath);
  db.exec("PRAGMA wal_autocheckpoint=6");
  for (let fence = 100; fence < 140; fence += 1) {
    db.run("BEGIN IMMEDIATE");
    db.run("UPDATE recovery_position SET fence=?", [fence]);
    commit(db, databasePath);
    expect(untouched(databasePath)).toBe(true);
  }
});

test.each(["before a decision", "while the log confirms it"])(
  "a copy written over a serving Hub %s pauses it and is refused afterwards",
  async (when) => {
    using hub = installation();
    const { databasePath } = hub.storage;
    hub.start("decide");
    copyFileSync(databasePath, hub.backup);
    {
      using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
      const log: HostedRecoveryLog = {
        ...port,
        append(entry) {
          if (when !== "before a decision") hub.put("over");
          return port.append(entry);
        },
      };
      const { authority } = await recoverAuthority(
        { log, coordinator: port },
        hub.storage,
        createSystemClock(),
        "reconcile",
      );
      using serving = authority;
      await Bun.sleep(10);
      if (when === "before a decision") hub.put("over");
      expect(
        await serving.recordDirectoryGrant({
          ...grant,
          destinations: ["work"],
        }),
      ).toEqual({ ok: false, code: "recovery-paused" });
    }
    expect(hub.start()).toEqual(refused);
  },
);

test("no reply is signed once a copy replaced the database", async () => {
  using hub = installation();
  hub.start("decide");
  copyFileSync(hub.storage.databasePath, hub.backup);
  using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
  let signing = false;
  const log: HostedRecoveryLog = {
    ...port,
    withCurrentFence(fence, emit) {
      if (signing) hub.put("over");
      return port.withCurrentFence(fence, emit);
    },
  };
  const { authority } = await recoverAuthority(
    { log, coordinator: port },
    hub.storage,
    createSystemClock(),
    "reconcile",
  );
  using serving = authority;
  expect(await serving.sign(() => "signed")).toEqual({
    ok: true,
    value: "signed",
  });
  await Bun.sleep(10);
  signing = true;
  expect(await serving.sign(() => "signed")).toEqual({
    ok: false,
    code: "unavailable",
  });
  expect(await serving.ready()).toBe(false);
});

test("a backup is a separate file that replaces nothing", () => {
  using hub = installation();
  hub.start("backup");
  const bytes = readFileSync(hub.backup);
  expect(() => hub.start("backup")).toThrow();
  expect(readFileSync(hub.backup)).toEqual(bytes);
  expect(readdirSync(hub.dir).filter((f) => /partial/.test(f))).toEqual([]);
});
