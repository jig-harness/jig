import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import {
  recoverAuthority,
  rehearseRestore,
} from "../../packages/hub/src/program/recovery.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { openAlone } from "../../packages/hub/src/storage/alone.ts";
import { writeBackup } from "../../packages/hub/src/storage/backup.ts";
import { writeApplicationId } from "../../packages/hub/src/storage/origin.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  BACKUP_APPLICATION_ID,
  HUB_APPLICATION_ID,
  HUB_SCHEMA_VERSION,
} from "../../packages/hub/src/storage/version.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { hubFiles, type Step } from "./hub-restore-fixture.ts";
import {
  damageLog,
  openLocalRecoveryAnchor,
} from "./recovery-log/local-anchor.ts";

const fixture = join(import.meta.dirname, "hub-restore-fixture.ts");

/** A provisioned Hub whose every start is a process of its own. */
function installation() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-restore-"));
  const { anchor, backup, storage } = hubFiles(dir);
  const { databasePath } = storage;
  provision(storage);
  {
    // The quarantine of its first start ended long ago.
    using db = new Database(databasePath);
    db.run("UPDATE instance_root SET quarantine_until=1");
  }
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
  async function lifeAsync(
    reason: "reconcile" | "restore",
    steps: readonly Step[],
  ) {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", fixture, dir, reason, ...steps],
      { stdout: "pipe", stderr: "pipe", timeout: 20_000 },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    const result = {
      exitCode: child.signalCode ? null : exitCode,
      signalCode: child.signalCode,
      stdout,
      stderr,
    };
    if (steps.includes("kill")) expectSpawnKilled(result, "killed Hub");
    else expectSpawnExit(result, 0, "Hub");
    return JSON.parse(stdout);
  }
  return {
    dir,
    backup,
    storage,
    start: (...steps: Step[]) => life("reconcile", steps),
    restore: () => life("restore", []),
    startAsync: (...steps: Step[]) => lifeAsync("reconcile", steps),
    restoreAsync: () => lifeAsync("restore", []),
    /** Put the backup at the database path, as an operator could. */
    put(how: "over" | "new") {
      if (how === "new")
        for (const file of [databasePath, ...siblings])
          rmSync(file, { force: true });
      for (const suffix of ["", "-wal"])
        if (existsSync(backup + suffix))
          copyFileSync(backup + suffix, databasePath + suffix);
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

test.concurrent.each(cases)(
  "a backup put %s the database, after a stop %j and missing %j, needs the restore command",
  async (how, end, missed) => {
    using hub = installation();
    await hub.startAsync("decide", "backup", ...missed, ...end);
    const before = hub.coordinator();
    hub.put(how);
    expect(await hub.startAsync()).toEqual(refused);
    expect(await hub.startAsync()).toEqual(refused);
    expect(hub.coordinator()).toEqual(before);
    const opened = {
      epoch: 1,
      quarantined: true,
      decisions: missed.includes("decide") ? 2 : 1,
      ...(missed.includes("partition") && { added: 0 }),
    };
    expect(await hub.restoreAsync()).toEqual(opened);
    expect(await hub.startAsync()).toEqual(opened);
  },
  30_000,
);

// A serving Hub adds partitions, so a backup is often older than one.
test("a restore takes a later partition and its rows from the recovery log", () => {
  using hub = installation();
  const rows = () => {
    using db = new Database(hub.storage.databasePath, { readonly: true });
    return {
      heads: db.query("SELECT * FROM partition_head ORDER BY p").all(),
      grants: db
        .query("SELECT * FROM access_revision WHERE p LIKE 'repo:%'")
        .all(),
    };
  };
  hub.start("decide", "backup", "fill", "decide");
  const complete = rows();
  expect(complete.grants).toHaveLength(1);
  hub.put("new");
  expect(rows().grants).toEqual([]);
  expect(hub.start()).toEqual(refused);
  expect(hub.restore()).toMatchObject({ epoch: 1, added: 1 });
  expect(rows()).toEqual(complete);
  expect(hub.start()).toMatchObject({ epoch: 1, added: 1 });
});

test("a restore upgrades a marked backup from an earlier schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-restore-"));
  try {
    const { storage } = hubFiles(dir);
    const { databasePath, instance } = storage;
    {
      using db = new Database(databasePath);
      for (const name of [
        "0001_authority.sql",
        "0002_inventory.sql",
        "0003_recovery.sql",
        "0004_origin.sql",
      ])
        db.exec(
          readFileSync(
            new URL(
              `../../packages/hub/src/storage/migrations/${name}`,
              import.meta.url,
            ),
            "utf8",
          ),
        );
      db.exec(`INSERT INTO instance_root VALUES (1,'${instance.instanceId}',1,'${instance.manifestDigest}',1);
        INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL);
        INSERT INTO work_order VALUES ('work','w','target',1,1,NULL,1,'{}');
        INSERT INTO attempt VALUES ('work','w',1,'host','boot',1,'lease',1000,NULL,NULL,NULL,1);
        INSERT INTO effect VALUES ('work','r','w',1,NULL,'launch','{}','digest',1000,'reserved','{}',NULL);
        INSERT INTO exclusive_target VALUES ('work','branch','ref','w',1,'r');
        INSERT INTO effect_recovery VALUES ('work','r',1,999,NULL,NULL,NULL);
        INSERT INTO effect_evidence VALUES ('work','r',1,'digest');
        PRAGMA user_version = 4`);
    }
    writeApplicationId(databasePath, BACKUP_APPLICATION_ID);
    const restore = Bun.spawnSync(
      [process.execPath, "--no-env-file", fixture, dir, "restore"],
      { timeout: 20_000 },
    );
    expectSpawnExit(restore, 0, "Hub");
    expect(JSON.parse(restore.stdout.toString())).toMatchObject({
      epoch: 1,
      quarantined: true,
      decisions: 0,
    });
    {
      using db = new Database(databasePath, { readonly: true });
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: HUB_SCHEMA_VERSION,
      });
      expect(db.query("PRAGMA application_id").get()).toEqual({
        application_id: HUB_APPLICATION_ID,
      });
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.query("SELECT reservation,status FROM effect").all()).toEqual([
        { reservation: "r", status: "reserved" },
      ]);
      expect(
        db.query("SELECT reservation FROM exclusive_target").all(),
      ).toEqual([{ reservation: "r" }]);
      expect(
        db.query("SELECT reservation,revision FROM effect_evidence").all(),
      ).toEqual([{ reservation: "r", revision: 1 }]);
    }
    const start = Bun.spawnSync(
      [process.execPath, "--no-env-file", fixture, dir, "reconcile"],
      { timeout: 20_000 },
    );
    expectSpawnExit(start, 0, "Hub");
    expect(JSON.parse(start.stdout.toString())).toMatchObject({
      epoch: 1,
      decisions: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const running: [Step[], Step[]][] = [
  [[], []],
  [["nonce"], []],
  [["decide"], []],
  [["nonce"], ["kill"]],
  [["decide"], ["kill"]],
];

test.concurrent.each(running)(
  "a copy of a running database and its log is refused, missing %j, after the stop %j",
  async (missed, end) => {
    using hub = installation();
    await hub.startAsync("decide", "copy", ...missed, ...end);
    const before = hub.coordinator();
    hub.put("over");
    expect(await hub.startAsync()).toEqual(refused);
    expect(hub.coordinator()).toEqual(before);
    expect(await hub.restoreAsync()).toMatchObject({
      epoch: 1,
      quarantined: true,
    });
    expect(await hub.startAsync()).toMatchObject({
      epoch: 1,
      decisions: missed.includes("decide") ? 2 : 1,
    });
  },
  30_000,
);

test("a copy beside the log of a crashed database is never merged with it", () => {
  using hub = installation();
  hub.start("decide");
  copyFileSync(hub.storage.databasePath, hub.backup);
  hub.start("decide", "nonces", "decide", "kill");
  hub.put("over");
  expect(hub.start()).toEqual(refused);
  expect(hub.restore()).toMatchObject({ epoch: 1, decisions: 3 });
  expect(hub.start()).toMatchObject({ epoch: 1, decisions: 3 });
}, 30_000);

test("a whole volume that went back to an earlier run is refused", () => {
  using hub = installation();
  const { databasePath } = hub.storage;
  const volume = join(hub.dir, "volume");
  hub.start("decide", "nonce", "kill");
  const files = ["", "-wal", "-run"];
  for (const file of files) copyFileSync(databasePath + file, volume + file);
  hub.start();
  for (const file of files) copyFileSync(volume + file, databasePath + file);
  expect(hub.start()).toEqual(refused);
  expect(hub.restore()).toMatchObject({ epoch: 1, decisions: 1 });
});

test("a crash around a commit leaves the count at most one behind", () => {
  using hub = installation();
  const { databasePath } = hub.storage;
  hub.start("nonce", "nonce", "nonce", "kill");
  const counted = readFileSync(`${databasePath}-run`, "utf8");
  expect(counted).toMatch(/^2 3 +\n$/);
  const lower = (count: number) =>
    writeFileSync(`${databasePath}-run`, counted.replace("2 3", `2 ${count}`));
  lower(1);
  expect(hub.start()).toEqual(refused);
  lower(2);
  expect(hub.start("kill")).toMatchObject({ epoch: 0 });
  rmSync(`${databasePath}-run`);
  expect(hub.start()).toEqual(refused);
  mkdirSync(`${databasePath}-run`);
  expect(hub.start()).toEqual(refused);
  expect(hub.restore()).toMatchObject({ epoch: 1 });
  expect(hub.start()).toMatchObject({ epoch: 1 });
});

test("a Hub that stops while a backup reads its database starts again", async () => {
  using hub = installation();
  hub.start("decide");
  const clock = createSystemClock();
  using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
  const { authority } = await recoverAuthority(
    { log: port, coordinator: port },
    hub.storage,
    clock,
    "reconcile",
  );
  expect(
    await authority.recordDirectoryGrant({ ...grant, destinations: ["work"] }),
  ).toEqual({ ok: true, changed: true });
  const reader = new Database(hub.storage.databasePath, { readonly: true });
  reader.run("BEGIN");
  reader.query("SELECT * FROM partition_head").all();
  await authority.stop();
  const stopped = { epoch: 0, decisions: 2 };
  expect(hub.start()).toMatchObject(stopped);
  expect(hub.start("nonce", "kill")).toMatchObject(stopped);
  reader.run("COMMIT");
  reader.close();
  expect(hub.start()).toMatchObject(stopped);
});

test("a crash inside a checkpoint that grows the file starts again", () => {
  using hub = installation();
  const { databasePath } = hub.storage;
  hub.start(...Array<Step>(200).fill("nonce"), "kill");
  // The checkpoint wrote the header with the new page count, and then stopped.
  const file = readFileSync(databasePath);
  file.writeUInt32BE(file.readUInt32BE(28) + 8, 28);
  writeFileSync(databasePath, file);
  using alone = openAlone(databasePath);
  expect(() => alone.query("SELECT 1 FROM sqlite_schema").get()).toThrow(
    "malformed",
  );
  expect(hub.start()).toMatchObject({ epoch: 0 });
}, 30_000);

// Set the number of kills to repeat this at length.
const kills = Number(process.env.JIG_HUB_KILLS ?? 8);

test(
  `a Hub killed ${kills} times while it commits starts again every time`,
  async () => {
    using hub = installation();
    for (let i = 0; i < kills; i += 1) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          fixture,
          hub.dir,
          "reconcile",
          "hammer",
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      const { value } = await child.stdout.getReader().read();
      expect(JSON.parse(new TextDecoder().decode(value))).toMatchObject({
        epoch: 0,
      });
      await Bun.sleep(Math.random() * (kills > 8 ? 900 : 50));
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
    }
    expect(hub.start()).toMatchObject({ epoch: 0 });
  },
  60_000 + kills * 5_000,
);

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

// The database holds every decision, so only the log shows the damage. Found
// later, a backup would be lost: no restore could replay over the hole.
const damages = [
  ["lost", "DELETE FROM recovery_entry WHERE seq=1"],
  ["changed", "UPDATE recovery_entry SET op_id='other' WHERE seq=1"],
  [
    "emptied",
    `UPDATE recovery_payload SET bytes=x'00' WHERE digest=
      (SELECT payload_digest FROM recovery_entry WHERE seq=1)`,
  ],
] as const;

test.concurrent.each(
  damages.flatMap(([damage, sql]) => [
    [damage, "by the disk", sql, "recovery-unsafe"] as const,
    [damage, "by another program", sql, "log-replaced"] as const,
  ]),
)(
  "a log with a %s old entry, damaged %s, refuses every command",
  async (_damage, by, sql, code) => {
    using hub = installation();
    await hub.startAsync("decide", "backup", "decide", "decide");
    const { anchor } = hubFiles(hub.dir);
    expect(damageLog(anchor, sql, by === "by the disk")).toBe(1);
    const before = hub.coordinator();
    const refusal = { refused: code };
    expect(await hub.startAsync()).toEqual(refusal);
    expect(await hub.restoreAsync()).toEqual(refusal);
    hub.put("new");
    expect(await hub.restoreAsync()).toEqual(refusal);
    expect(hub.coordinator()).toEqual(before);
  },
);

test("a backup that the log could not restore is not written", async () => {
  using hub = installation();
  hub.start("decide", "decide");
  const lost = "DELETE FROM recovery_entry WHERE seq=1";
  expect(damageLog(hubFiles(hub.dir).anchor, lost, true)).toBe(1);
  using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
  await expect(
    writeBackup(hub.storage, hub.backup, (copy) =>
      rehearseRestore({ log: port, coordinator: port }, copy),
    ),
  ).rejects.toThrow("recovery-unsafe");
  expect(readdirSync(hub.dir).filter((f) => /backup/.test(f))).toEqual([]);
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

const unavailable = async () => ({ ok: false, code: "unavailable" }) as const;
const unreachable = { readPartitions: unavailable };

test.each(["readPartitions", "readTail", "readPurgeMarkers"] as const)(
  "a start refused by %s of its log leaves a crashed database able to start",
  async (read) => {
    using hub = installation();
    hub.start("decide", "kill");
    const before = hub.coordinator();
    const causes: unknown[] = [];
    {
      using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
      await expect(
        recoverAuthority(
          {
            log: { ...port, [read]: unavailable },
            coordinator: port,
            onFailure: (cause) => causes.push(cause),
          },
          hub.storage,
          createSystemClock(),
          "reconcile",
        ),
      ).rejects.toThrow("recovery-unavailable");
    }
    expect(causes).toMatchObject([{ code: "unavailable" }]);
    expect(hub.coordinator()).toEqual(before);
    expect(hub.start()).toMatchObject({ epoch: 0, decisions: 1 });
  },
);

const generations = (hub: ReturnType<typeof installation>) => {
  using db = new Database(hub.storage.databasePath, { readonly: true });
  using log = new Database(hubFiles(hub.dir).anchor, { readonly: true });
  return {
    stored: db.query("SELECT generation FROM instance_root").values().flat(),
    recorded: log
      .query("SELECT authority_generation FROM authority_advance ORDER BY 1")
      .values()
      .flat(),
  };
};

test("a restore that stops before its commit is repeated at a higher authority generation", async () => {
  using hub = installation();
  hub.start("decide", "backup");
  hub.put("new");
  {
    using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
    const log: HostedRecoveryLog = {
      ...port,
      withCurrentFence: async () => ({ ok: false, code: "unavailable" }),
    };
    await expect(
      recoverAuthority(
        { log, coordinator: port },
        hub.storage,
        createSystemClock(),
        "restore",
      ),
    ).rejects.toThrow("recovery-unavailable");
  }
  expect(generations(hub)).toEqual({ stored: [1], recorded: [2] });
  expect(hub.start()).toEqual(refused);
  expect(hub.restore()).toMatchObject({ epoch: 2 });
  expect(generations(hub)).toEqual({ stored: [3], recorded: [2, 3] });
  expect(hub.start()).toMatchObject({ epoch: 2 });
  expect(generations(hub)).toEqual({ stored: [3], recorded: [2, 3] });
});

test.each([["before"], ["after"]])(
  "a database at another authority generation than the log is refused %s a restore",
  (when) => {
    using hub = installation();
    hub.start("decide", "backup");
    if (when === "after") {
      hub.put("new");
      hub.restore();
      hub.start();
    }
    const before = hub.coordinator();
    {
      using db = new Database(hub.storage.databasePath);
      db.run("UPDATE instance_root SET generation=generation+1");
    }
    const unsafe = { refused: "recovery-unsafe" };
    expect(hub.start()).toEqual(unsafe);
    expect(hub.restore()).toEqual(unsafe);
    expect(hub.coordinator()).toEqual(before);
  },
);

test("a refused first start leaves the Hub never started", async () => {
  using hub = installation();
  const deadline = () => {
    using db = new Database(hub.storage.databasePath, { readonly: true });
    return db
      .query("SELECT quarantine_until AS until FROM instance_root")
      .get();
  };
  {
    using db = new Database(hub.storage.databasePath);
    db.run("UPDATE instance_root SET quarantine_until=0");
  }
  {
    using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor, {
      partitions: ["directory", "work"],
    });
    await expect(
      recoverAuthority(
        { log: { ...port, ...unreachable }, coordinator: port },
        hub.storage,
        createSystemClock(),
        "reconcile",
      ),
    ).rejects.toThrow("recovery-unavailable");
  }
  expect(deadline()).toEqual({ until: 0 });
  expect(hub.start()).toMatchObject({ epoch: 0, quarantined: true });
});

test("no refused command disturbs the Hub that serves the database", async () => {
  using hub = installation();
  hub.start();
  using port = openLocalRecoveryAnchor(hubFiles(hub.dir).anchor);
  const ports = { log: port, coordinator: port };
  const clock = createSystemClock();
  const { authority } = await recoverAuthority(
    ports,
    hub.storage,
    clock,
    "reconcile",
  );
  using serving = authority;
  const decide = () =>
    serving.recordDirectoryGrant({
      ...grant,
      subject: crypto.randomUUID(),
      destinations: ["work"],
    });
  expect(await decide()).toEqual({ ok: true, changed: true });
  for (const reason of ["reconcile", "restore"] as const) {
    // The Hub decides while the other command waits for the log.
    const log = {
      ...port,
      async readPartitions() {
        expect(await decide()).toEqual({ ok: true, changed: true });
        return unreachable.readPartitions();
      },
    };
    await expect(
      recoverAuthority({ ...ports, log }, hub.storage, clock, reason),
    ).rejects.toThrow("recovery-unavailable");
    expect(await serving.ready()).toBe(true);
    expect(await decide()).toEqual({ ok: true, changed: true });
  }
  provision(hub.storage);
  expect(await serving.ready()).toBe(true);
});

test("a Hub that crashed on a checkpoint by a request nonce starts again", () => {
  using hub = installation();
  hub.start("decide", "nonces", "kill");
  expect(hub.start()).toMatchObject({ epoch: 0, decisions: 1 });
}, 30_000);

test.each(["before a decision", "while the log confirms it"])(
  "a copy written over a serving Hub %s pauses it and is refused afterwards",
  async (when) => {
    using hub = installation();
    hub.start("decide", "backup");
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
  hub.start("decide", "backup");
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

test.each(["signature", "check of its readiness"])(
  "a Hub whose recovery log was replaced pauses at its next %s",
  async (next) => {
    using hub = installation();
    hub.start("decide");
    const { anchor } = hubFiles(hub.dir);
    const causes: unknown[] = [];
    using port = openLocalRecoveryAnchor(anchor);
    const { authority } = await recoverAuthority(
      {
        log: port,
        coordinator: port,
        onFailure: (cause) => causes.push(cause),
      },
      hub.storage,
      createSystemClock(),
      "reconcile",
    );
    using serving = authority;
    expect(await serving.ready()).toBe(true);
    copyFileSync(anchor, `${anchor}-copy`);
    renameSync(`${anchor}-copy`, anchor);
    if (next === "signature")
      expect(await serving.sign(() => "signed")).toMatchObject({ ok: false });
    expect(await serving.ready()).toBe(false);
    expect(causes).toEqual(["invalid-anchor-evidence"]);
    expect(
      await serving.recordDirectoryGrant({ ...grant, destinations: ["work"] }),
    ).toEqual({ ok: false, code: "recovery-paused" });
  },
);

test("a backup is a separate file that replaces nothing", () => {
  using hub = installation();
  hub.start("backup");
  const bytes = readFileSync(hub.backup);
  expect(() => hub.start("backup")).toThrow();
  expect(readFileSync(hub.backup)).toEqual(bytes);
  expect(readdirSync(hub.dir).filter((f) => /partial/.test(f))).toEqual([]);
});

// Every commit counts itself, or a copy that lacks it would pass.
test("only one function commits to the Hub database", () => {
  const storage = join(import.meta.dirname, "../../packages/hub/src/storage");
  const commits = readdirSync(storage, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
    .flatMap((file) =>
      [
        ...readFileSync(join(storage, file), "utf8").matchAll(
          /(?:(?:run|exec|query|prepare)\(\s*["'`]|sql`)\s*(?:COMMIT|END)\b/gi,
        ),
      ].map(() => file),
    );
  expect(commits).toEqual(["origin.ts"]);
});
