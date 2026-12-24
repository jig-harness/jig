// A log that a newer release wrote meets an older one. The older release is
// this one: the entries it can't apply are made up.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { failureFields } from "../../packages/hub/src/program/failure-fields.ts";
import type { ProvisionConfig } from "../../packages/hub/src/program/config.ts";
import {
  connectRehearsal,
  recoverAuthority,
  rehearseRestore,
} from "../../packages/hub/src/program/recovery.ts";
import { rehearse } from "../../packages/hub/src/program/rehearse-restore.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { migrations } from "../../packages/hub/src/storage/schema.ts";
import {
  copyStill,
  digests,
} from "../../packages/hub/src/storage/still-copy.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { hubFiles } from "./hub-restore-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";
import { appendNewerEntry, change } from "./recovery-log/newer-entry.ts";

const partitions = ["directory", "work"];
const event = (family: string, ...more: string[]) => [
  "work",
  family,
  "one",
  1,
  "one",
  1,
  "{}",
  ...more,
];

/** The columns of a host's report that this database has, with these details. */
function hostReport(payload: object) {
  using db = new Database(":memory:");
  for (const step of migrations) db.exec(step);
  const given: Record<string, string | number> = {
    p: "work",
    source: "host-status",
    event_id: "report",
    host_id: "runner",
    details: JSON.stringify({ payload }),
  };
  return db
    .query<{ name: string; type: string; notnull: number }, []>(
      "SELECT name,type,\"notnull\" FROM pragma_table_info('observation') ORDER BY cid",
    )
    .all()
    .map(
      ({ name, type, notnull }) =>
        given[name] ?? (notnull ? (type === "TEXT" ? "x" : 1) : null),
    );
}

/** A stopped Hub with one decision, and what its restore reports. */
async function stoppedHub() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-newer-"));
  const { anchor, storage } = hubFiles(dir);
  provision(storage);
  using port = openLocalRecoveryAnchor(anchor, { partitions });
  const ports = { log: port, coordinator: port };
  const { authority } = await recoverAuthority(
    ports,
    storage,
    createSystemClock(),
    "reconcile",
  );
  const decided = await authority.recordDirectoryGrant({
    ...grant,
    subject: "one",
    destinations: ["work"],
  });
  expect(decided.ok).toBe(true);
  await authority.stop();
  authority[Symbol.dispose]();
  return {
    anchor,
    storage,
    async refusals() {
      using log = openLocalRecoveryAnchor(anchor, { partitions });
      const reported: object[] = [];
      const onFailure = (...failure: Parameters<typeof failureFields>) =>
        void reported.push(failureFields(...failure));
      const rehearsal = rehearseRestore(
        { log, coordinator: log, onFailure },
        storage,
      );
      const code = await rehearsal.then(
        () => undefined,
        (error) => error.code,
      );
      return { code, reported };
    },
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test.each([
  [
    "a table it doesn't have",
    change("future_wait", ["work", "x"]),
    {
      kind: "future_wait",
      problem: "unknown-kind",
    },
  ],
  [
    "a column its schema lacks",
    change("event_record", event("upkeep", "x")),
    {
      kind: "event_record",
      family: "upkeep",
      problem: "unknown-column",
    },
  ],
  [
    "fewer columns",
    change("event_record", event("upkeep").slice(0, -1)),
    {
      kind: "event_record",
      family: "upkeep",
      problem: "missing-column",
    },
  ],
  [
    "a value its schema refuses",
    change("event_record", [...event("upkeep").slice(0, -1), null]),
    { kind: "event_record", family: "upkeep", problem: "refused-value" },
  ],
  [
    "another row before it",
    change("event_record", event("upkeep"), event("upkeep")),
    { kind: "event_record", family: "upkeep", problem: "different-row" },
  ],
  [
    "a row of another partition",
    change("event_record", ["repo:a/b", ...event("upkeep").slice(1)]),
    { kind: "event_record", family: "upkeep", problem: "other-partition" },
  ],
  [
    "a table's name in the shape of a secret",
    change("ghp_abcdefghijklmnopqrstuvwxyz0123456789", ["work"]),
    { problem: "unknown-kind" },
  ],
  [
    "a table's name that is no name",
    change("Private words", ["work"]),
    {
      problem: "unknown-kind",
    },
  ],
])("a restore names an entry with %s", async (_what, row, named) => {
  using hub = await stoppedHub();
  expect(await hub.refusals()).toEqual({ code: undefined, reported: [] });
  const seq = await appendNewerEntry(hub.anchor, "work", [row]);
  expect(await hub.refusals()).toEqual({
    code: "recovery-unsafe",
    reported: [{ code: "invalid-database", partition: "work", seq, ...named }],
  });
});

test("a restore names an entry that it can store but not read", async () => {
  using hub = await stoppedHub();
  const seq = await appendNewerEntry(hub.anchor, "work", [
    change("event_record", event("upkeep")),
    change("observation", hostReport({ runnerProviderRoutes: [{}] })),
  ]);
  expect(await hub.refusals()).toEqual({
    code: "recovery-unsafe",
    reported: [
      {
        code: "invalid-database",
        partition: "work",
        seq,
        kind: "observation",
        problem: "unreadable-value",
      },
    ],
  });
});

test("a rehearsal of files that changed meanwhile proves nothing", async () => {
  using hub = await stoppedHub();
  const { anchor, storage } = hub;
  const { databasePath } = storage;
  // The first replay finds no fault; a newer entry arrives before it ends.
  const replay: typeof connectRehearsal = async (...given) => {
    const tried = await connectRehearsal(...given);
    await appendNewerEntry(anchor, "work", [change("future_wait", ["work"])]);
    return tried;
  };
  const provisioned = { storage } as ProvisionConfig;
  await expect(
    rehearse(provisioned, databasePath, anchor, replay),
  ).rejects.toThrow("hub-busy");
  await expect(rehearse(provisioned, databasePath, anchor)).rejects.toThrow(
    "recovery-unsafe",
  );
});

test("a copy waits until nothing writes to the file, and gives up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-still-"));
  try {
    const file = join(dir, "log.sqlite");
    const target = join(dir, "copy.sqlite");
    writeFileSync(file, "main");
    writeFileSync(`${file}-wal`, "before the fold");
    // Changes the file under the reader the given number of times.
    const copyDuring = (changes: number) => {
      let made = 0;
      return copyStill(file, target, (moment) => {
        if (moment !== "copied") return;
        if (made++ >= changes) return;
        writeFileSync(file, `main ${changes} ${made}`);
        rmSync(`${file}-wal`, { force: true });
      });
    };
    expect(await copyDuring(1)).toBe(digests(file));
    expect(readFileSync(target, "utf8")).toBe("main 1 1");
    // The log that the first try copied is gone from the original.
    expect(existsSync(`${target}-wal`)).toBe(false);
    expect(await copyDuring(Number.POSITIVE_INFINITY)).toBeUndefined();
    // A fold takes the log away after the copy has found it.
    writeFileSync(`${file}-wal`, "to be folded");
    let taken = 0;
    const folded = await copyStill(file, target, (moment, part) => {
      if (moment !== "found" || part !== "-wal") return;
      taken += 1;
      rmSync(`${file}-wal`);
    });
    expect(taken).toBe(1);
    expect(folded).toBe(digests(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restore takes a new family of a row that it knows", async () => {
  using hub = await stoppedHub();
  const row = change("event_record", event("upkeep"));
  await appendNewerEntry(hub.anchor, "work", [row]);
  expect(await hub.refusals()).toEqual({ code: undefined, reported: [] });
});

const digest = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every file of a directory by its content, so a new one shows as well. */
const contents = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, digest(join(dir, name))]),
  );

test("rehearse-restore reports the first refused entry and leaves the files alone", async () => {
  await withProgram(async ({ config, run, serve, enrollment, clock }) => {
    const { databasePath } = config;
    const home = dirname(databasePath);
    const log = join(home, "recovery-log.sqlite");
    const backup = join(home, "backup.sqlite");
    const overrides = {
      recoveryLogPath: log,
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", overrides);
    clock.set(-360_000);
    await serve(
      async ({ host }) => {
        clock.set(0);
        run("backup", overrides, undefined, [backup]);
        await enrollment(host).join();
      },
      { overrides },
    );
    // Copies elsewhere, as an operator has them: the log's own checks would
    // refuse to serve from its copy.
    const copies = mkdtempSync(join(tmpdir(), "jig-hub-copies-"));
    try {
      const at = {
        database: join(copies, "database.sqlite"),
        log: join(copies, "log.sqlite"),
      };
      const copyLog = () => {
        for (const suffix of ["", "-wal"])
          if (existsSync(log + suffix))
            copyFileSync(log + suffix, at.log + suffix);
      };
      copyFileSync(backup, at.database);
      chmodSync(at.database, 0o444);
      copyLog();
      const rehearse = (error?: string) => {
        const before = contents(copies);
        const output = run("rehearse-restore", overrides, error, [
          at.database,
          at.log,
        ]);
        expect(contents(copies)).toEqual(before);
        const lines = output.split("\n").filter((line) => /^\{/.test(line));
        const report = lines.find((line) => line.includes('"rehearsed"'));
        return JSON.parse(report ?? "{}").rehearsed;
      };
      const whole = rehearse();
      expect(whole).toEqual({
        replays: true,
        replayed: expect.any(Number),
        originalsUnchanged: true,
      });
      expect(whole.replayed).toBeGreaterThan(0);

      const seq = await appendNewerEntry(log, "work", [
        change("future_wait", ["work", "first"]),
      ]);
      await appendNewerEntry(log, "directory", [
        change("later_kind", ["directory", "second"]),
      ]);
      copyLog();
      const entry = { partition: "work", seq, kind: "future_wait" };
      expect(rehearse("no way back to this one")).toEqual({
        replays: false,
        refused: {
          code: "invalid-database",
          ...entry,
          problem: "unknown-kind",
        },
        originalsUnchanged: true,
      });

      // The restore itself says the same, and it moves nothing either.
      const live = digest(log);
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(databasePath + suffix, { force: true });
      copyFileSync(backup, databasePath);
      const refusal = run("restore", overrides, "recovery-unsafe");
      expect(refusal).toContain('"kind":"future_wait"');
      expect(refusal).toContain('"problem":"unknown-kind"');
      expect(digest(log)).toBe(live);
    } finally {
      rmSync(copies, { recursive: true, force: true });
    }
  });
}, 90_000);

test("rehearse-restore refuses what it can't rehearse", async () => {
  await withProgram(async ({ config, run }) => {
    const overrides = {
      recoveryLogPath: join(dirname(config.databasePath), "log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", overrides);
    const { databasePath } = config;
    const { recoveryLogPath } = overrides;
    const command = "rehearse-restore";
    run(command, overrides, "expected backup", [databasePath]);
    run(command, overrides, "absolute path", ["hub.sqlite", recoveryLogPath]);
    run(command, overrides, "no such file", [databasePath, "/missing"]);
    const swapped = run(command, overrides, "log-invalid", [
      databasePath,
      databasePath,
    ]);
    expect(swapped).toContain(databasePath);
    const files = readdirSync(dirname(databasePath));
    expect(files.filter((name) => name.includes("rehearsal"))).toEqual([]);
  });
}, 90_000);
