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

test.each([
  ["uncaughtException", "throw new Error('crash-private-marker')"],
  [
    "unhandledRejection",
    "void Promise.reject(new Error('crash-private-marker'))",
  ],
  ["process.exit", "process.exit(0)"],
])(
  "the installed Hub recovers after %s with unfolded dispatcher writes",
  async (reason, action) => {
    await withProgram(async (program) => {
      const { run, serve, enrollment, clock } = program;
      const { log, in: at } = paths(program);
      const wal = `${log}-wal`;
      const overrides = logAt(log);
      const trigger = at("crash-now");
      writeFileSync(
        at("fault.js"),
        `
      import { existsSync } from "node:fs";
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(trigger)})) return;
        clearInterval(timer);
        ${action};
      }, 5);
      timer.unref();
    `,
      );
      run("provision", overrides);
      clock.set(-360_000);
      const acknowledged = new Map<
        string,
        {
          hostId: string;
          grantRevision: number;
          incarnation: string;
          grantExpiresAtMs: number;
        }
      >();
      let crashed:
        | { signal: Bun.Subprocess["signalCode"]; stderr: string }
        | undefined;
      const dispatchers = (host: string) => [
        enrollment(host),
        enrollment(host, undefined, "second-state"),
      ];
      await serve(
        async ({ host }) => {
          clock.set(0);
          const hosts = dispatchers(host);
          for (const dispatcher of hosts) await dispatcher.join();
          const main = stamps(log);
          const size = statSync(wal).size;
          const replies = await Promise.all(
            hosts.map((dispatcher) => dispatcher.host("restart")),
          );
          for (const {
            hostId,
            grantRevision,
            incarnation,
            grantExpiresAtMs,
          } of replies) {
            expect(grantRevision).toBe(2);
            acknowledged.set(hostId, {
              hostId,
              grantRevision,
              incarnation,
              grantExpiresAtMs,
            });
          }
          expect(acknowledged.size).toBe(2);
          expect(stamps(log)).toEqual(main);
          expect(statSync(wal).size).toBeGreaterThan(size);
        },
        {
          overrides,
          preload: at("fault.js"),
          async fault(child, stderr) {
            writeFileSync(trigger, "");
            expect(await within(child.exited, 5000)).toBeDefined();
            crashed = { signal: child.signalCode, stderr: await stderr };
          },
        },
      );
      await serve(
        async ({ host, feed }) => {
          expect(await readiness(feed)).toBe(200);
          for (const dispatcher of dispatchers(host)) {
            const status = await dispatcher.host("status");
            const expected = acknowledged.get(status.hostId);
            expect(expected).toBeDefined();
            expect(status).toMatchObject(expected ?? {});
          }
        },
        { overrides },
      );
      expect(crashed?.signal).toBe("SIGKILL");
      const stderr = crashed?.stderr ?? "";
      expect(stderr).not.toContain("crash-private-marker");
      expect(
        stderr.split("\n").filter((line) => line.includes("hub.fatal")),
      ).toEqual([`{"event":"hub.fatal","reason":"${reason}"}`]);
    });
  },
  90_000,
);

test("an error escaping the Hub command is fatal and logs only its category", async () => {
  await withProgram(async ({ runBeside }) => {
    const result = await runBeside("missing-private-marker.json");
    expect(result.stderr).toBe(
      '{"event":"hub.fatal","reason":"uncaughtException"}\n',
    );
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
