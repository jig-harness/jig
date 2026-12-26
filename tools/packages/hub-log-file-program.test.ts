// The installed Hub with its recovery log in a file, and no database server.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { connectRecovery } from "../../packages/hub/src/program/recovery.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { noteChanged } from "../../packages/hub/src/recovery-log/sqlite-place.ts";
import {
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import { type Program, withProgram } from "./hub-program-install.ts";
import { within } from "./hub-server-inbox.ts";
import { sendRequest } from "./hub-server-wire.ts";

/** The configuration fields of a log in a file. JSON leaves out the others. */
const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

function paths({ config }: Program) {
  const directory = dirname(config.databasePath);
  return {
    database: config.databasePath,
    log: join(directory, "recovery-log.sqlite"),
    in: (name: string) => join(directory, name),
  };
}

const stamps = (...files: string[]) =>
  files.map((file) => {
    const { ino, ctimeNs, size } = statSync(file, { bigint: true });
    return `${ino}:${ctimeNs}:${size}`;
  });

async function readiness(feed: string) {
  const reply = await sendRequest(new URL(feed), {
    path: "/ready",
    method: "GET",
  });
  return reply.status;
}

/** A module that runs `action` in the Hub once the trigger file exists. */
function faultModule(program: Program, action: string) {
  const { in: at } = paths(program);
  const trigger = at("fault-now");
  writeFileSync(
    at("fault.js"),
    `
      import { existsSync, rmSync } from "node:fs";
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(trigger)})) return;
        rmSync(${JSON.stringify(trigger)});
        clearInterval(timer);
        ${action};
      }, 5);
      timer.unref();
    `,
  );
  return { preload: at("fault.js"), pull: () => writeFileSync(trigger, "") };
}

/** Two dispatchers on one machine, each with its own state directory. */
const twoDispatchers = ({ enrollment }: Program, host: string) => [
  enrollment(host),
  enrollment(host, undefined, "second-state"),
];

test("the installed Hub recovers after process.exit with unfolded dispatcher writes", async () => {
  await withProgram(async (program) => {
    const { run, serve, clock } = program;
    const { log } = paths(program);
    const wal = `${log}-wal`;
    const overrides = logAt(log);
    const fault = faultModule(program, "process.exit(0)");
    run("provision", overrides);
    clock.set(-360_000);
    let acknowledged: object[] = [];
    let crashed: { signal: unknown; stderr: string } | undefined;
    await serve(
      async ({ host }) => {
        clock.set(0);
        const hosts = twoDispatchers(program, host);
        for (const dispatcher of hosts) await dispatcher.join();
        const main = stamps(log);
        const size = statSync(wal).size;
        const replies = await Promise.all(
          hosts.map((dispatcher) => dispatcher.host("restart")),
        );
        acknowledged = replies.map(
          ({ hostId, grantRevision, incarnation, grantExpiresAtMs }) => ({
            hostId,
            grantRevision,
            incarnation,
            grantExpiresAtMs,
          }),
        );
        expect(replies.map((reply) => reply.grantRevision)).toEqual([2, 2]);
        expect(stamps(log)).toEqual(main);
        expect(statSync(wal).size).toBeGreaterThan(size);
      },
      {
        overrides,
        preload: fault.preload,
        async fault(child, stderr) {
          fault.pull();
          expect(await within(child.exited, 5000)).toBeDefined();
          crashed = { signal: child.signalCode, stderr: await stderr };
        },
      },
    );
    await serve(
      async ({ host, feed }) => {
        expect(await readiness(feed)).toBe(200);
        for (const [i, dispatcher] of twoDispatchers(program, host).entries())
          expect(await dispatcher.host("status")).toMatchObject(
            acknowledged[i] ?? {},
          );
      },
      { overrides },
    );
    expect(crashed?.signal).toBe("SIGKILL");
    expect(crashed?.stderr).toEndWith(
      '{"event":"hub.fatal","reason":"process.exit"}\n',
    );
  });
}, 90_000);

test.each([
  [
    "uncaughtException",
    "setTimeout(function stray() { throw new RangeError('stray-secret') }, 0)",
  ],
  [
    "unhandledRejection",
    "(function stray() { void Promise.reject(new RangeError('stray-secret')) })()",
  ],
])(
  "the installed Hub goes on after %s and logs where it came from",
  async (reason, action) => {
    await withProgram(async (program) => {
      const { run, serve, clock } = program;
      const overrides = logAt(paths(program).log);
      const { preload, pull } = faultModule(program, action);
      run("provision", overrides);
      clock.set(-360_000);
      const lines = await serve(
        async ({ host, feed }) => {
          clock.set(0);
          const [dispatcher] = twoDispatchers(program, host);
          await dispatcher?.join();
          pull();
          const trigger = paths(program).in("fault-now");
          for (let tries = 0; existsSync(trigger) && tries < 500; tries++)
            await Bun.sleep(10);
          expect(existsSync(trigger)).toBe(false);
          expect(await dispatcher?.host("restart")).toMatchObject({
            grantRevision: 2,
          });
          expect(await readiness(feed)).toBe(200);
        },
        { overrides, preload },
      );
      const strays = lines.filter(({ event }) => event === "hub.stray-error");
      expect(strays).toEqual([
        expect.objectContaining({ reason, error: "RangeError" }),
      ]);
      expect(JSON.stringify(strays)).toMatch(/"stray fault\.js:\d+:\d+"/);
      expect(JSON.stringify(lines)).not.toContain("stray-secret");
    });
  },
  90_000,
);

test("an error escaping the Hub command is fatal and logs only its kind and place", async () => {
  await withProgram(async ({ runBeside }) => {
    const result = await runBeside("missing-private-marker.json");
    const { event, reason, at } = JSON.parse(result.stderr);
    expect({ event, reason }).toEqual({
      event: "hub.fatal",
      reason: "uncaughtException",
    });
    expect(at).toContainEqual(expect.stringMatching(/main\.js:\d+:\d+$/));
    expect(result.stderr).not.toContain("private-marker");
  });
}, 60_000);

/** Give an index of a database that nobody has open another page, as a power cut
 * can that loses the index's own. */
function damageIndex(database: string, header: "empty" | "unreadable") {
  using db = new Database(database, { readonly: true });
  using asked = db.prepare(
    "SELECT rootpage,(SELECT page_size FROM pragma_page_size) FROM sqlite_schema WHERE name='sqlite_autoindex_partition_head_1'",
  );
  const [root = 0, size = 0] = (asked.values()[0] ?? []).map(Number);
  const page = Buffer.alloc(size);
  if (header === "empty")
    // An index page without cells.
    page.set([10, 0, 0, 0, 0, size >> 8, size & 255, 0]);
  const file = openSync(database, "r+");
  writeSync(file, page, 0, size, (root - 1) * size);
  closeSync(file);
}

function integrity(database: string) {
  using db = new Database(database, { readonly: true });
  using check = db.prepare("PRAGMA integrity_check(1)");
  return check.values()[0]?.[0];
}

test("backup refuses a database with a damaged index until the documented repair", async () => {
  await withProgram(async (program) => {
    const { run } = program;
    const { database, log, in: at } = paths(program);
    const overrides = logAt(log);
    run("provision", overrides);
    const whole = at("whole.sqlite");
    copyFileSync(database, whole);
    const backup = at("backup.sqlite");
    for (const referred of [false, true]) {
      if (referred) {
        // A row that refers to one whose key the empty index lacks. Without it
        // only the check of the finished copy finds that damage.
        using db = new Database(whole, { readwrite: true });
        db.run(
          "INSERT INTO replay (caller,operation,retry_key,p,payload_digest,op_id,outcome,received_ms) VALUES ('a','b','c','work','d','e','f',0)",
        );
      }
      for (const header of ["unreadable", "empty"] as const) {
        copyFileSync(whole, database);
        damageIndex(database, header);
        run("backup", overrides, 'section "After the database is damaged"', [
          backup,
        ]);
        expect(readdirSync(dirname(backup)).join()).not.toContain("backup");
      }
    }
    expect(integrity(database)).not.toBe("ok");
    {
      using db = new Database(database, { readwrite: true });
      db.run("REINDEX");
    }
    expect(integrity(database)).toBe("ok");
    run("backup", overrides, undefined, [backup]);
    expect(integrity(backup)).toBe("ok");
  });
}, 60_000);

/** The way back to an earlier schema. */
const schemaBack = ["--schema", "12"];

test("provision --schema leaves the database of a Hub that serves alone", async () => {
  await withProgram(async (program) => {
    const { run, serve, enrollment, clock } = program;
    const { database, log } = paths(program);
    const overrides = logAt(log);
    run("provision", overrides);
    clock.set(-360_000);
    await serve(
      async ({ host, feed }) => {
        clock.set(0);
        await enrollment(host).join();
        const files = [database, `${database}-wal`];
        const before = stamps(...files);
        expect(statSync(`${database}-wal`).size).toBeGreaterThan(0);
        run("provision", overrides, "storage-unavailable", schemaBack);
        expect(stamps(...files)).toEqual(before);
        expect(await readiness(feed)).toBe(200);
      },
      { overrides },
    );
  });
}, 60_000);

// Root reads every directory.
test.skipIf(process.getuid?.() === 0)(
  "provision --schema changes nothing while the database's log cannot be made durable",
  async () => {
    await withProgram(async (program) => {
      const { run, serve, enrollment, clock } = program;
      const { log, in: at } = paths(program);
      const folder = at("database");
      mkdirSync(folder, { mode: 0o700 });
      const database = join(folder, "hub.sqlite");
      const overrides = { ...logAt(log), databasePath: database };
      run("provision", overrides);
      clock.set(-360_000);
      await serve(
        async ({ host }) => {
          clock.set(0);
          await enrollment(host).join();
        },
        { overrides, crash: true },
      );
      const files = [database, `${database}-wal`];
      const bytes = () => files.map((file) => Bun.hash(readFileSync(file)));
      const before = bytes();
      expect(statSync(`${database}-wal`).size).toBeGreaterThan(0);
      // SQLite works here, but nobody can flush the name of the log.
      chmodSync(folder, 0o300);
      try {
        run("provision", overrides, "storage-unavailable", schemaBack);
      } finally {
        chmodSync(folder, 0o700);
      }
      expect(bytes()).toEqual(before);
      run("provision", overrides, undefined, schemaBack);
      using db = new Database(database, { readonly: true });
      expect(db.query("PRAGMA user_version").values()).toEqual([[12]]);
    });
  },
  60_000,
);

test("provision, start, decide, kill, start, back up and restore with the log in a file", async () => {
  await withProgram(async (program) => {
    const { run, serve, enrollment, clock } = program;
    const { database, log, in: at } = paths(program);
    const overrides = logAt(log);
    const backup = at("backup.sqlite");

    run("provision", overrides);
    const made = stamps(database, log, `${log}-note`);
    run("provision", overrides);
    expect(stamps(database, log, `${log}-note`)).toEqual(made);

    // The quarantine of a first start has ended by the real time.
    clock.set(-360_000);
    let hostId = "";
    await serve(
      async ({ host }) => {
        clock.set(0);
        ({ hostId } = await enrollment(host).join());
      },
      { overrides, crash: true },
    );
    await serve(
      async ({ host, feed }) => {
        expect(await readiness(feed)).toBe(200);
        const programs = enrollment(host);
        expect(await programs.administer(["hosts"])).toMatchObject([
          { hostId, status: "active" },
        ]);
        // Both commands leave a Hub that serves alone.
        run("provision", overrides);
        run("backup", overrides, undefined, [backup]);
        // The backup misses this decision.
        await programs.administer(["revoke", "host", hostId]);
        expect(await readiness(feed)).toBe(200);
      },
      { overrides },
    );

    for (const suffix of ["", "-wal", "-shm"])
      rmSync(database + suffix, { force: true });
    copyFileSync(backup, database);
    run("start", overrides, "restore-required");
    expect(run("restore", overrides)).toContain('"recoveryEpoch":1');
    await serve(
      async ({ host }) => {
        expect(await enrollment(host).administer(["hosts"])).toMatchObject([
          { hostId, status: "revoked" },
        ]);
      },
      { overrides },
    );

    // A database that is lost altogether comes back from the log.
    for (const suffix of ["", "-wal", "-shm", "-run"])
      rmSync(database + suffix, { force: true });
    run("provision", overrides);
    run("start", overrides, "restore-required");
    expect(run("restore", overrides)).toContain('"recoveryEpoch":2');
    await serve(
      async ({ host }) => {
        expect(await enrollment(host).administer(["hosts"])).toMatchObject([
          { hostId, status: "revoked" },
        ]);
      },
      { overrides },
    );
  });
}, 90_000);

test("a start settles a tracker assignee id that an older release left behind", async () => {
  await withProgram(async (program) => {
    const { config, run, serve } = program;
    const { database, log } = paths(program);
    const overrides = logAt(log);
    run("provision", overrides);
    {
      const { instanceId, generation, expectedManifestDigest } = config;
      await using opened = await connectRecovery(
        { logPath: log },
        {
          databasePath: database,
          instance: {
            instanceId,
            generation,
            manifestDigest: expectedManifestDigest,
          },
        },
        createSystemClock(),
        { log: () => undefined },
      );
      const { authority } = opened;
      const partition = "tracker:linear";
      expect((await authority.addPartition(partition)).ok).toBe(true);
      const sourceUpdatedAtMs = Date.now();
      const read = await authority.recordTrustedRead({
        captured: authority.captureSourceTarget({
          partition,
          target: '["team","1"]',
        }),
        sourceUpdatedAtMs,
        coverage: "complete",
        reads: [
          {
            kind: "tracker",
            observation: {
              sourceInstanceId: "linear",
              namespace: "team",
              itemId: "1",
              observedAtMs: sourceUpdatedAtMs,
              state: "open",
              assignee: "Bob",
              assigneeId: "bob-id",
            },
          },
        ],
      });
      expect(read.ok).toBe(true);
    }
    {
      using db = new Database(database);
      db.run(`UPDATE source_item SET assignee_id='alice-id',
        family_revision=json_set(family_revision,'$.assigneeId.revision',1)`);
    }
    await serve(
      async ({ feed }) => {
        expect(await readiness(feed)).toBe(200);
        using db = new Database(database, { readonly: true });
        expect(db.query("SELECT assignee_id FROM source_item").all()).toEqual([
          { assignee_id: "bob-id" },
        ]);
      },
      { overrides },
    );
  });
}, 60_000);

test("each refusal of the log says in one line what happened, where and what to do", async () => {
  await withProgram(async (program) => {
    const { run, serve } = program;
    const { database, log, in: at } = paths(program);
    const refused = (
      command: string,
      code: string,
      file: string,
      next: string,
      overrides: object = logAt(log),
    ) => {
      const output = run(command, overrides, code).trimEnd();
      const line = output.split("\n").at(-1) ?? "";
      expect(line).toStartWith(`${code}: ${file}: `);
      expect(line).toContain(next);
    };
    const provisionAgain = "main.js provision <configuration>";
    const newHub = '"After the recovery log is lost"';

    // Nothing but `provision` makes a log.
    run("provision");
    refused("start", "log-missing", log, provisionAgain);
    refused("restore", "log-missing", log, provisionAgain);
    expect(existsSync(log)).toBe(false);
    writeFileSync(`${log}-wal`, "entries of a lost log");
    refused(
      "provision",
      "log-leftovers",
      `${log}-wal`,
      "run the command again",
    );
    rmSync(`${log}-wal`);
    run("provision", logAt(log));

    // One that other Hubs or programs use.
    const other = at("other.sqlite");
    run("provision", {
      ...logAt(other),
      instanceId: "other",
      databasePath: at("other-database.sqlite"),
    });
    for (const command of ["provision", "start", "restore"])
      refused(command, "log-foreign", other, "instanceId", logAt(other));
    {
      // This handle cannot write, and closes last. So the log stays as it is.
      using _keeper = new Database(log, { readonly: true });
      _keeper.query("SELECT * FROM coordinator").all();
      using holder = new Database(log);
      holder.run("BEGIN IMMEDIATE");
      refused("start", "log-busy", log, "Stop the other Hub");
    }

    const served = async ({ feed }: { feed: string }) =>
      expect(await readiness(feed)).toBe(200);
    await serve(served, { overrides: logAt(log) });

    // A used database never gets a second log.
    const second = at("second.sqlite");
    refused("provision", "log-missing", second, newHub, logAt(second));
    expect(existsSync(second)).toBe(false);

    const copy = at("copy.sqlite");
    for (const suffix of ["", "-note"])
      copyFileSync(log + suffix, copy + suffix);
    refused("start", "log-moved", copy, "original", logAt(copy));
    const text = at("notes.txt");
    writeFileSync(text, "no recovery log\n".repeat(100), { mode: 0o600 });
    refused("start", "log-invalid", text, newHub, logAt(text));

    // A log that misses the runs of this database. `restore` refuses it too.
    {
      using db = new Database(database);
      db.run("UPDATE database_origin SET fence=fence+10");
    }
    for (const command of ["start", "restore"])
      refused(command, "log-older", log, newHub);

    expectSpawnExit(Bun.spawnSync(["cp", copy, log]), 0, "cp");
    for (const command of ["provision", "start", "restore"])
      refused(command, "log-replaced", log, newHub);
    expectSpawnExit(Bun.spawnSync(["chmod", "640", log]), 0, "chmod");
    refused("start", "log-insecure", log, newHub);
  });
}, 90_000);

test("a Hub whose log is replaced while it serves is no longer ready and logs why", async () => {
  await withProgram(async (program) => {
    const { run, serve } = program;
    const { log, in: at } = paths(program);
    run("provision", logAt(log));
    const copy = at("copy.sqlite");
    copyFileSync(log, copy);
    const lines = await serve(
      async ({ feed }) => {
        expect(await readiness(feed)).toBe(200);
        expectSpawnExit(Bun.spawnSync(["cp", copy, log]), 0, "cp");
        expect(await readiness(feed)).toBe(503);
      },
      { overrides: logAt(log) },
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: "hub.recovery",
        fields: { kind: "log-replaced" },
      }),
    );
    run("start", logAt(log), "log-replaced");
  });
}, 60_000);

const copyAt = (log: string, copy: string) => ({
  ...logAt(log),
  recoveryCopyPath: copy,
});

test("a Hub with a recovery copy keeps decisions there and warns on one file system", async () => {
  await withProgram(async (program) => {
    const { run, serve, enrollment, clock } = program;
    const { log, in: at } = paths(program);
    const copy = at("recovery-copy.sqlite");
    const overrides = copyAt(log, copy);
    run("provision", overrides);
    expect(existsSync(copy)).toBe(true);
    clock.set(-360_000);
    let hostId = "";
    const lines = await serve(
      async ({ host }) => {
        clock.set(0);
        ({ hostId } = await enrollment(host).join());
        await enrollment(host).administer(["revoke", "host", hostId]);
      },
      { overrides },
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: "hub.recovery-copy",
        fields: { state: "same-filesystem" },
      }),
    );
    using coordinator = openSqliteRecoveryCoordinator(copy);
    const fence = await coordinator.readCoordinator("hub");
    if (!fence.ok) throw new Error(fence.code);
    using copied = openSqliteRecoveryLog(copy);
    const tail = await copied.readTail({
      ...fence.value,
      partition: "directory",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    });
    if (!tail.ok) throw new Error(tail.code);
    expect(tail.value.entries.length).toBeGreaterThan(0);
  });
}, 90_000);

test("rebuild-log makes a lost log from its copy under a new recovery epoch", async () => {
  await withProgram(async (program) => {
    const { run, serve, enrollment, clock } = program;
    const { log, in: at } = paths(program);
    const copy = at("recovery-copy.sqlite");
    const overrides = copyAt(log, copy);
    run("provision", overrides);
    clock.set(-360_000);
    let hostId = "";
    await serve(
      async ({ host }) => {
        clock.set(0);
        ({ hostId } = await enrollment(host).join());
      },
      { overrides },
    );
    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(log + suffix, { force: true });
    expect(existsSync(log)).toBe(false);
    writeFileSync(`${log}-note`, "leftover note");
    const leftover = run("rebuild-log", overrides, "log-leftovers").trimEnd();
    expect(leftover.split("\n").at(-1) ?? "").toStartWith(
      `log-leftovers: ${log}-note: `,
    );
    expect(leftover).toContain("run the command again");
    expect(leftover).not.toContain("main.js provision");
    rmSync(`${log}-note`);
    const output = run("rebuild-log", overrides);
    const rebuilt = JSON.parse(output.trim()) as {
      rebuilt: { coordinatorFenceToken: number; recoveryEpoch: number };
    };
    expect(rebuilt.rebuilt.coordinatorFenceToken).toBeGreaterThan(1);
    expect(rebuilt.rebuilt.recoveryEpoch).toBeGreaterThan(0);
    expect(existsSync(log)).toBe(true);
    // The copy reaches the rebuilt log's new epoch.
    {
      using coordinator = openSqliteRecoveryCoordinator(copy);
      expect(await coordinator.readCoordinator("hub")).toEqual({
        ok: true,
        value: {
          instanceId: "hub",
          coordinatorFenceToken: rebuilt.rebuilt.coordinatorFenceToken,
          recoveryEpoch: rebuilt.rebuilt.recoveryEpoch,
        },
      });
    }
    // A surviving database is behind the rebuilt epoch and requires restore before start.
    run("start", overrides, "restore-required");
    run("restore", overrides);
    await serve(
      async ({ host, feed }) => {
        expect(await readiness(feed)).toBe(200);
        expect(await enrollment(host).administer(["hosts"])).toMatchObject([
          { hostId, status: "active" },
        ]);
      },
      { overrides },
    );
  });
}, 120_000);

test("log-behind-copy refuses start and restore and guides recovery from the copy", async () => {
  await withProgram(async (program) => {
    const { run, serve, enrollment, clock } = program;
    const { database, log, in: at } = paths(program);
    const copy = at("recovery-copy.sqlite");
    const overrides = copyAt(log, copy);
    run("provision", overrides);
    clock.set(-360_000);
    let hostId = "";
    await serve(
      async ({ host }) => {
        clock.set(0);
        ({ hostId } = await enrollment(host).join());
      },
      { overrides },
    );
    // Snapshot the first disk (database and primary log) while the copy stays independent.
    const savedDatabase = at("saved-database.sqlite");
    const savedLog = at("saved-log.sqlite");
    copyFileSync(database, savedDatabase);
    copyFileSync(log, savedLog);
    await serve(
      async ({ host }) => {
        await enrollment(host).administer(["revoke", "host", hostId]);
      },
      { overrides },
    );
    // Roll back the first disk in place (keeping the inode, as a volume snapshot does), leaving the copy ahead.
    for (const suffix of ["", "-wal", "-shm", "-run"])
      rmSync(database + suffix, { force: true });
    copyFileSync(savedDatabase, database);
    for (const suffix of ["-wal", "-shm", "-note"])
      rmSync(log + suffix, { force: true });
    copyFileSync(savedLog, log);
    noteChanged(log);

    const startRefusal = run("start", overrides, "log-behind-copy");
    expect(startRefusal).toMatch(
      /stop the Hub.*prevent automatic restart.*move/i,
    );
    expect(startRefusal).toContain("main.js rebuild-log <configuration>");
    expect(startRefusal).toContain("main.js restore <configuration>");
    run("restore", overrides, "log-behind-copy");

    // Following the refusal's procedure resolves the older log from the copy.
    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(log + suffix, { force: true });
    run("rebuild-log", overrides);
    run("restore", overrides);
    await serve(
      async ({ host, feed }) => {
        expect(await readiness(feed)).toBe(200);
        expect(await enrollment(host).administer(["hosts"])).toMatchObject([
          { hostId, status: "revoked" },
        ]);
      },
      { overrides },
    );
  });
}, 120_000);

test("a damaged copy beside a whole log is made again by the steps that its refusal names", async () => {
  await withProgram(async (program) => {
    const { run, serve } = program;
    const { log, in: at } = paths(program);
    const copy = at("recovery-copy.sqlite");
    const overrides = copyAt(log, copy);
    run("provision", overrides);
    const ready = async ({ feed }: { feed: string }) =>
      expect(await readiness(feed)).toBe(200);
    await serve(ready, { overrides });

    writeFileSync(copy, "damaged ".repeat(2000));
    noteChanged(copy);
    for (const command of ["start", "provision", "restore"]) {
      const refusal = run(command, overrides, "log-invalid");
      expect(refusal).toContain(`log-invalid: ${copy}: `);
      expect(refusal).toContain("no damage was found in the log itself");
      expect(refusal).toContain(
        "If recoveryCopyPath is a symbolic link, move the link away too.",
      );
      expect(refusal).toContain("main.js provision <configuration>");
      expect(refusal).not.toContain("rebuild-log");
    }

    const elsewhere = copyAt(at("no-log.sqlite"), copy);
    const refusal = run("rebuild-log", elsewhere, "log-invalid");
    expect(refusal).toContain(`log-invalid: ${copy}: `);
    expect(refusal).toContain("neither file can be made again from the other");
    expect(refusal).not.toMatch(/main\.js (?:rebuild-log|provision)/);
    expect(existsSync(at("no-log.sqlite"))).toBe(false);

    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(copy + suffix, { force: true });
    run("provision", overrides);
    await serve(ready, { overrides });
  });
}, 90_000);

test.each([
  ["lost a piece of evidence", "DELETE FROM recovery_evidence", "log-replaced"],
  [
    "holds evidence of another instance",
    "UPDATE recovery_evidence SET instance_id='other'",
    "log-invalid",
  ],
  ["no longer says which file it is", "DELETE FROM log_home", "log-invalid"],
])(
  "beside a whole log, a copy that %s is made again by the steps that the refusal names, and nothing is lost",
  async (_, change, code) => {
    await withProgram(async (program) => {
      const { run, serve } = program;
      const { log, in: at } = paths(program);
      const copy = at("recovery-copy.sqlite");
      const overrides = copyAt(log, copy);
      run("provision", overrides);
      const ready = async ({ feed }: { feed: string }) =>
        expect(await readiness(feed)).toBe(200);
      await serve(ready, { overrides });
      const alter = (file: string, statement: string) => {
        {
          using db = new Database(file);
          db.run("PRAGMA foreign_keys=OFF");
          db.run(statement);
          db.run("PRAGMA wal_checkpoint(TRUNCATE)");
        }
        noteChanged(file);
      };
      const bytes = "the words of a person";
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      for (const file of [log, copy])
        alter(
          file,
          `INSERT INTO recovery_evidence VALUES ('hub','kept',1,'${digest}',CAST('${bytes}' AS BLOB))`,
        );
      alter(copy, change);

      for (const command of ["start", "provision", "restore"]) {
        const refusal = run(command, overrides, code);
        expect(refusal).toContain(`${code}: ${copy}: `);
        expect(refusal).toContain("main.js provision <configuration>");
        expect(refusal).not.toContain("rebuild-log");
      }
      for (const suffix of ["", "-wal", "-shm", "-note"])
        rmSync(copy + suffix, { force: true });
      run("provision", overrides);
      await serve(ready, { overrides });
      for (const file of [log, copy]) {
        using db = new Database(file, { readonly: true });
        expect(
          db.query("SELECT instance_id,digest FROM recovery_evidence").values(),
        ).toEqual([["hub", digest]]);
      }
    });
  },
  90_000,
);

test("a Hub whose recovery copy was replaced is no longer ready and logs why", async () => {
  await withProgram(async (program) => {
    const { run, serve } = program;
    const { log, in: at } = paths(program);
    const copy = at("recovery-copy.sqlite");
    const overrides = copyAt(log, copy);
    run("provision", overrides);
    const other = at("other-copy.sqlite");
    copyFileSync(copy, other);
    const lines = await serve(
      async ({ feed }) => {
        expect(await readiness(feed)).toBe(200);
        rmSync(copy);
        copyFileSync(other, copy);
        expect(await readiness(feed)).toBe(503);
      },
      { overrides },
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: "hub.recovery",
        fields: { kind: "log-replaced" },
      }),
    );
  });
}, 60_000);

test("provision refuses a lost log while its copy remains and names rebuild-log", async () => {
  await withProgram(async (program) => {
    const { run } = program;
    const { log, in: at } = paths(program);
    const copy = at("recovery-copy.sqlite");
    const overrides = copyAt(log, copy);
    run("provision", overrides);
    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(log + suffix, { force: true });
    const output = run("provision", overrides, "log-missing");
    expect(output).toContain("main.js rebuild-log <configuration>");
    expect(existsSync(log)).toBe(false);
  });
}, 60_000);
