// One read of a used Hub's files fails, as on a disk that meets a passing error.
// A paused Hub looks again and goes on, but never on a log that is damaged or
// behind its copy. A start or a backup that met it in the Hub's own database
// asks for a second try before it names damage.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSystemClock } from "../../../packages/hub/src/adapters/system-clock.ts";
import { Refusal } from "../../../packages/hub/src/program/failure.ts";
import { proveStart } from "../../../packages/hub/src/program/installed.ts";
import { LEAST_RUN_MS } from "../../../packages/hub/src/program/pause-watch.ts";
import {
  checkSqliteRecoveryLog,
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { noteChanged } from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import { DamagedDatabase } from "../../../packages/hub/src/storage/connection.ts";
import { withProgram } from "../hub-program-install.ts";
import type {
  Damage,
  DatabaseRead,
  PausedLook,
} from "./failed-read-process.ts";
import { buildFullDisk, compiler, outcomeOn } from "./full-disk-library.ts";

const withFailedRead = test.skipIf(compiler === null);

let directory: string;
let disk: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-failed-read-"));
  disk = buildFullDisk(directory);
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const looksWith = (damage: Damage) =>
  outcomeOn<PausedLook[]>(
    { directory, disk },
    "failed-read-process.ts",
    "pause",
    damage,
  );

const IN_DOUBT = /^log-(invalid|replaced)$/;

withFailedRead(
  "a paused Hub goes on after one failed read of its log or the copy, and asks for a person when it stays",
  async () => {
    const met = await looksWith("nothing");
    const once = met.filter(({ ended }) => ended);
    // The look that met it, and the next one.
    expect(once.filter(({ looks }) => looks.length > 2)).toEqual([]);
    expect(
      once.filter(({ looks }) => IN_DOUBT.test(looks[0] ?? "")).length,
    ).toBeGreaterThan(50);
    const stays = met.filter(({ ended }) => !ended);
    expect(stays.length).toBeGreaterThan(5);
    for (const { looks, needs } of stays)
      if (IN_DOUBT.test(looks[0] ?? ""))
        expect([looks.length, needs]).toEqual([4, "restart"]);
      else expect(needs).toBe("repair");
    expect(met.flatMap(({ wrote }) => wrote)).toEqual([]);
  },
  110_000,
);

withFailedRead.each([
  ["a log with damaged pages", "pages", "log-invalid"],
  ["a copy with damaged pages", "copy-pages", "log-invalid"],
  ["a log that was changed by another program", "note", "log-replaced"],
  ["a copy that was changed by another program", "copy-note", "log-replaced"],
  ["a log behind its copy", "older-log", "log-behind-copy"],
] as const)(
  "a Hub that paused over %s stays paused and writes nothing, also when a read fails on top",
  async (_, damage, code) => {
    const met = await looksWith(damage);
    expect(met.length).toBeGreaterThan(10);
    for (const { looks, ended, needs, wrote } of met) {
      expect([ended, needs, wrote]).toEqual([false, "restart", []]);
      expect(looks.at(-1)).toBe(code);
    }
    // A log behind its copy is no doubtful verdict: the first one stands.
    const [whole] = met;
    expect(whole?.looks.length).toBe(damage === "older-log" ? 1 : 4);
  },
  110_000,
);

test("a look at a log in doubt reads both files whole and writes to neither", () => {
  const path = join(directory, "look.sqlite");
  const copyPath = join(directory, "look-copy.sqlite");
  createSqliteRecoveryLog(path, "hub", ["work"]);
  createSqliteRecoveryCopy(path, copyPath);
  const files = [path, copyPath].flatMap((file) =>
    ["", "-wal", "-note"].map((suffix) => file + suffix),
  );
  const contents = () =>
    files.map((file) =>
      // SQLite makes an empty write-ahead log when it opens a file without one.
      existsSync(file) ? readFileSync(file, "base64") : "",
    );
  const look = () => {
    try {
      checkSqliteRecoveryLog(path, copyPath);
      return "whole";
    } catch (error) {
      return error instanceof RecoveryLogFault ? error.code : error;
    }
  };
  /** Change a file as the Hub does, with its note. */
  const change = (file: string, statement: string) => {
    using db = new Database(file, { readwrite: true, create: false });
    db.run(statement);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    noteChanged(file);
  };
  expect(look()).toBe("whole");
  // The copy misses a change. Only an open that is not a look brings it over.
  change(path, "UPDATE log_home SET changes=changes+1");
  const lagging = contents();
  expect(look()).toBe("whole");
  expect(contents()).toEqual(lagging);
  openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  expect(contents()).not.toEqual(lagging);
  // A wrong count of free pages, which only SQLite's own check of the copy finds.
  const sound = readFileSync(copyPath);
  const pages = Buffer.from(sound);
  pages.writeUInt32BE(5, 36);
  for (const [bytes, found] of [
    [pages, "log-invalid"],
    [sound, "whole"],
  ] as const) {
    writeFileSync(copyPath, bytes);
    noteChanged(copyPath);
    expect(look()).toBe(found);
  }
  // Damage in both, which no comparison finds.
  for (const file of [path, copyPath])
    change(
      file,
      "INSERT INTO recovery_payload VALUES ('hub','no digest',x'00')",
    );
  const damaged = contents();
  openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  expect(look()).toBe("log-invalid");
  expect(contents()).toEqual(damaged);
});

test("the proof of a start looks at a log in doubt before anything else", async () => {
  const logPath = join(directory, "text.sqlite");
  writeFileSync(logPath, "text ".repeat(2_000), { mode: 0o600 });
  const storage = { databasePath: join(directory, "none.sqlite") };
  const proof = (isLogInDoubt: boolean) =>
    proveStart(
      { recovery: { logPath } } as Parameters<typeof proveStart>[0],
      storage as Parameters<typeof proveStart>[1],
      createSystemClock(),
      { log: () => undefined },
      {
        fence: {
          instanceId: "hub",
          coordinatorFenceToken: 1,
          recoveryEpoch: 0,
        },
      },
      {},
      isLogInDoubt,
    ).catch(({ code }) => code);
  expect(await proof(true)).toBe("log-invalid");
  expect(await proof(false)).toBe("unprovisioned-database");
});

test("a file that is no database is named damaged without a second try", () => {
  const path = join(directory, "text-hub.sqlite");
  writeFileSync(path, "text ".repeat(2_000));
  let met: unknown;
  try {
    using db = new Database(path, { readonly: true });
    db.query("SELECT 1 FROM sqlite_schema").get();
  } catch (error) {
    met = error;
  }
  const said = (cause: unknown) =>
    Refusal.damaged(path, new DamagedDatabase("damaged", { cause })).message;
  expect(said(met)).not.toContain(ONCE_MORE);
  // SQLite's own check names what it found, without an error.
  expect(said(undefined)).toContain(ONCE_MORE);
});

const ONCE_MORE =
  "one failed read of the disk can look the same as a damaged file, and this run cannot tell which it was. First check the disk, and run this once more. Only if it says the same again, go on with this: ";

withFailedRead.each(["start", "backup"] as const)(
  "a %s that meets one failed read of the Hub's own database names no step before a second try, and that one works",
  async (command) => {
    const met = await outcomeOn<DatabaseRead[]>(
      { directory, disk },
      "failed-read-process.ts",
      "database",
      command,
    );
    expect(met.filter(({ next }) => next !== undefined)).toEqual([]);
    const refusals = met.flatMap(({ refused }) => refused ?? []);
    expect(
      refusals.filter(
        (says) =>
          /damaged|SQLITE_CORRUPT|main\.js restore/.test(
            says.replace(ONCE_MORE, ""),
          ) && !says.includes(ONCE_MORE),
      ),
    ).toEqual([]);
    // The code that SQLite gives where it does tell the two apart.
    for (const says of refusals.filter((says) => says.includes("SQLITE_IOERR")))
      expect(says).toContain("Check the disk");
    expect(
      refusals.filter((says) => says.includes(ONCE_MORE)).length,
    ).toBeGreaterThan(30);
  },
  110_000,
);

/** Fails the flush of one decision, which pauses the Hub, and then one read of
 * its log. The file `read-failed` says that this read was met. */
const FAULTS = `
const { dlopen } = require("bun:ffi");
const fs = require("node:fs");
const { Database } = require("bun:sqlite");
const { FAULTS_IN, FAULTS_DISK, FAULTS_READ } = process.env;
const { symbols } = dlopen(FAULTS_DISK, {
  fail_read: { args: ["cstring", "i32", "i32"], returns: "void" },
  disk_calls: { args: [], returns: "i32" },
});
const named = (fd) => fs.readlinkSync("/proc/self/fd/" + fd);
let isArmed = false;
const { fsync } = fs;
fs.fsync = (fd, done) => {
  if (!fs.existsSync(FAULTS_IN + "/pause") || !named(fd).endsWith("log.sqlite-wal"))
    return fsync(fd, done);
  fs.rmSync(FAULTS_IN + "/pause");
  symbols.fail_read(Buffer.from(FAULTS_IN + "/log.sqlite\\0"), Number(FAULTS_READ), 0);
  isArmed = true;
  done(Object.assign(new Error("i/o error"), { code: "EIO" }));
};
for (const name of ["run", "query"]) {
  const real = Database.prototype[name];
  Database.prototype[name] = function (...given) {
    if (isArmed && symbols.disk_calls() >= Number(FAULTS_READ)) {
      isArmed = false;
      fs.writeFileSync(FAULTS_IN + "/read-failed", "");
    }
    return real.apply(this, given);
  };
}
`;

withFailedRead(
  "the installed Hub that paused looks again after one failed read of its log, and ends itself for its next start",
  async () => {
    await withProgram(async ({ cwd, run, serve, enrollment, clock }) => {
      const overrides = {
        recoveryLogPath: join(cwd, "log.sqlite"),
        recoveryCopyPath: join(cwd, "copy.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      };
      const preload = join(cwd, "faults.js");
      writeFileSync(preload, FAULTS);
      run("provision", overrides);
      clock.set(-360_000);
      clock.movesTimers();
      let ended: { exitCode: unknown; stderr: string } | undefined;
      await serve(
        async ({ host }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          await dispatcher.join();
          writeFileSync(join(cwd, "pause"), "");
          await dispatcher.host("restart", [], 1);
        },
        {
          overrides,
          preload,
          env: {
            LD_PRELOAD: disk,
            FAULTS_IN: cwd,
            FAULTS_DISK: disk,
            FAULTS_READ: "20",
          },
          async fault(child, stderr) {
            const end = performance.now() + 20_000;
            for (
              let at = LEAST_RUN_MS;
              child.exitCode === null && performance.now() < end;
              at += 10_000
            ) {
              clock.set(at);
              await Bun.sleep(100);
            }
            ended = { exitCode: child.exitCode, stderr: await stderr };
          },
        },
      );
      expect(existsSync(join(cwd, "read-failed"))).toBe(true);
      expect(ended?.exitCode).toBe(1);
      const lines = (ended?.stderr ?? "").trimEnd().split("\n");
      expect(lines.pop()).toStartWith("pause-over: ");
      const pauses = lines
        .map((line) => JSON.parse(line))
        .filter(({ event }) => event === "hub.recovery-pause")
        .map(({ fields: { needs, problem } }) => [needs, problem]);
      expect(pauses).toEqual([
        ["nothing", undefined],
        ["nothing", expect.stringMatching(/^(SQLITE_CORRUPT|log-\w+)$/)],
      ]);
      await serve(
        async ({ host }) =>
          expect(await enrollment(host).host("status")).toMatchObject({
            grantRevision: 2,
          }),
        { overrides },
      );
    });
  },
  90_000,
);
