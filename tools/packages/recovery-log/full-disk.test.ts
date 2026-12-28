// The disk is full while the recovery log or its copy is made. Making room and
// running the command again has to give a log that works, and a log that ever
// held a change is never made anew.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { withProgram } from "../hub-program-install.ts";
import type { Beside, FailedFlush } from "./failed-flush-process.ts";
import type { Making, Mode, Outcome } from "./full-disk-process.ts";

// The full disk replaces functions of the C library, and finds the name of an
// open file in /proc.
const compiler = process.platform === "linux" ? Bun.which("cc") : null;
const withFullDisk = test.skipIf(compiler === null);

let directory: string;
let disk: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-full-disk-"));
  disk = join(directory, "full-disk.so");
  if (compiler === null) return;
  const source = join(import.meta.dirname, "full-disk.c");
  const built = Bun.spawnSync(
    [compiler, "-shared", "-fPIC", "-o", disk, source, "-ldl"],
    { timeout: 30_000 },
  );
  expectSpawnExit(built, 0, "cc");
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const SWEEPS = (
  [
    ["a new Hub's log and its copy", "new"],
    ["the copy of a log that holds changes", "copy"],
    ["a lost log, from its copy", "rebuild"],
  ] as const
).flatMap(([what, making]) =>
  (
    [
      ["once at", "once"],
      ["from", "stays"],
    ] as const
  ).map(([how, mode]) => [how, what, making, mode] as const),
);

/** Run a program of this directory with the broken disk loaded, and give what it
 * prints as JSON. */
async function outcomeOf<T>(program: string, ...what: string[]): Promise<T> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dirname, program),
      ...what,
      directory,
      disk,
    ],
    {
      env: { ...process.env, LD_PRELOAD: disk },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 100_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0, what.join("-"));
  return JSON.parse(stdout);
}

withFullDisk.each(SWEEPS)(
  "a disk that is full %s any write while it makes %s can be repaired by making room",
  async (_, __, making: Making, mode: Mode) => {
    const { points, refused, unrepaired } = await outcomeOf<Outcome>(
      "full-disk-process.ts",
      making,
      mode,
    );
    expect(unrepaired).toEqual([]);
    // The disk was full, and the command said so.
    expect(points).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(points / 2);
  },
  110_000,
);

withFullDisk.each([
  ["no copy", "nothing"],
  ["a synchronous copy", "copy"],
  ["a copy that misses a change", "older-copy"],
] as const)(
  "a start of a log with %s that meets one failed flush never calls it damaged, and the next one serves",
  async (_, beside: Beside) => {
    const starts = await outcomeOf<FailedFlush[]>(
      "failed-flush-process.ts",
      beside,
    );
    expect(starts.filter(({ next }) => next !== undefined)).toEqual([]);
    const refusals = starts.flatMap(({ refused }) => refused ?? []);
    const ofLog = refusals.filter((refusal) => /\blog-[a-z]/.test(refusal));
    expect(
      ofLog.filter(
        (refusal) =>
          !/Error: log-unavailable: .*Check the disk.* run this again/.test(
            refusal,
          ),
      ),
    ).toEqual([]);
    expect(ofLog.length).toBeGreaterThan(5);
  },
  110_000,
);

withFullDisk(
  "the installed Hub starts after a provision that a full disk ended was run again",
  async () => {
    await withProgram(async ({ cwd, run, runBeside, serve }) => {
      let refused = 0;
      for (let from = 1; ; from += 25) {
        const at = (name: string) => join(cwd, `${name}-${from}.sqlite`);
        const overrides = {
          databasePath: at("hub"),
          recoveryLogPath: at("recovery-log"),
          recoveryCopyPath: at("recovery-copy"),
          recoveryUrlFile: undefined,
          recoveryOperatorUrlFile: undefined,
        };
        const { exitCode, stderr } = await runBeside("provision", {
          overrides,
          env: {
            LD_PRELOAD: disk,
            FULL_DISK_PREFIX: join(cwd, "recovery-"),
            FULL_DISK_FROM: String(from),
          },
        });
        if (exitCode === 0) break;
        // SQLite reports a refused flush as an error of the disk.
        expect(stderr).toMatch(/^log-(full|unavailable): /m);
        refused += 1;
        run("provision", overrides);
        await serve(() => Promise.resolve(), { overrides });
      }
      expect(refused).toBeGreaterThan(4);
    });
  },
  110_000,
);

withFullDisk.each(["log", "copy"])(
  "a rebuild-log that a full disk of the %s ended can be finished by the steps that the next one names",
  async (side) => {
    await withProgram(async ({ cwd, run, runBeside }) => {
      let named = 0;
      let ended = false;
      for (let from = 1; !ended; from += 4) {
        const at = (name: string) => join(cwd, `${name}-${from}.sqlite`);
        const overrides = {
          databasePath: at("hub"),
          recoveryLogPath: at("recovery-log"),
          recoveryCopyPath: at("recovery-copy"),
          recoveryUrlFile: undefined,
          recoveryOperatorUrlFile: undefined,
        };
        run("provision", overrides);
        for (const suffix of ["", "-wal", "-shm", "-note"])
          rmSync(at("recovery-log") + suffix, { force: true });
        const { exitCode, stderr } = await runBeside("rebuild-log", {
          overrides,
          env: {
            LD_PRELOAD: disk,
            FULL_DISK_PREFIX: join(cwd, `recovery-${side}`),
            FULL_DISK_FROM: String(from),
          },
        });
        ended = exitCode === 0;
        if (ended) break;
        expect(stderr).toMatch(/^log-(full|unavailable): .*run this again/m);
        if (!existsSync(at("recovery-log"))) {
          run("rebuild-log", overrides);
          continue;
        }
        named += 1;
        const again = run("rebuild-log", overrides, "log-exists");
        expect(again).not.toContain("another command made");
        const steps = [...again.matchAll(/main\.js ([a-z-]+)/g)];
        expect(steps.map(([, step]) => step)).toEqual(["provision", "restore"]);
        run("provision", overrides);
        run("start", overrides, "restore-required");
        run("restore", overrides);
      }
      expect(named).toBeGreaterThan(side === "log" ? 0 : 2);
    });
  },
  110_000,
);

test("a log or copy that held a change is refused when it is cut short, and stays as it is", async () => {
  await withProgram(async ({ cwd, run, serve }) => {
    const at = (name: string) => join(cwd, name);
    const overrides = {
      recoveryLogPath: at("recovery-log.sqlite"),
      recoveryCopyPath: at("recovery-copy.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", overrides);
    await serve(() => Promise.resolve(), { overrides });
    // Opening a file without its write-ahead log makes an empty one.
    const stored = () =>
      Object.fromEntries(
        readdirSync(cwd)
          .filter((name) => /^recovery-.*(?<!-shm)$/.test(name))
          .filter((name) => statSync(at(name)).size > 0)
          .sort()
          .map((name) => [name, Bun.hash(readFileSync(at(name))).toString()]),
      );
    // First the copy, then the log too: as a full disk once left a new one.
    for (const name of ["recovery-copy.sqlite", "recovery-log.sqlite"]) {
      truncateSync(at(name), 4096);
      rmSync(at(`${name}-wal`), { force: true });
      rmSync(at(`${name}-shm`), { force: true });
      const before = stored();
      for (const action of ["provision", "start"])
        run(action, overrides, "log-");
      run("rebuild-log", overrides, "log-exists");
      expect(stored()).toEqual(before);
    }
  });
}, 60_000);
