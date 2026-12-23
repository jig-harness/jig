// The installed Hub with its recovery log in a file, and no database server.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { connectRecovery } from "../../packages/hub/src/program/recovery.ts";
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
    refused("provision", "log-leftovers", `${log}-wal`, provisionAgain);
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
