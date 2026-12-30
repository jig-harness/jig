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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { Refusal } from "../../../packages/hub/src/program/failure.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { withProgram } from "../hub-program-install.ts";
import {
  type Beside,
  type FailedSweep,
  sweepRange,
  type Target,
} from "./failed-flush-process.ts";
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
    ["a new Hub's log and its copy", "new", 2],
    ["the copy of a log that holds changes", "copy", 1],
    ["a lost log, from its copy", "rebuild", 2],
  ] as const
).flatMap(([what, making, parts]) =>
  (
    [
      ["once at", "once"],
      ["from", "stays"],
    ] as const
  ).flatMap(([how, mode]) =>
    Array.from({ length: parts }, (_, index) => {
      const part = index + 1;
      const label = parts > 1 ? ` (part ${part} of ${parts})` : "";
      return [how, what, label, making, mode, part, parts] as const;
    }),
  ),
);

const READ_SWEEPS: readonly (readonly [
  label: string,
  beside: Beside,
  target: Exclude<Target, "all">,
  part: number,
  parts: number,
  places: number,
])[] = [
  ["no copy", "nothing", "log", 1, 1, 20],
  ["a synchronous copy (log)", "copy", "log", 1, 1, 50],
  ["a synchronous copy (copy)", "copy", "copy", 1, 1, 50],
  [
    "a copy that misses a change (log, part 1 of 2)",
    "older-copy",
    "log",
    1,
    2,
    25,
  ],
  [
    "a copy that misses a change (log, part 2 of 2)",
    "older-copy",
    "log",
    2,
    2,
    25,
  ],
  [
    "a copy that misses a change (copy, part 1 of 2)",
    "older-copy",
    "copy",
    1,
    2,
    25,
  ],
  [
    "a copy that misses a change (copy, part 2 of 2)",
    "older-copy",
    "copy",
    2,
    2,
    25,
  ],
];

test("split sweeps cover every place once without gaps or empty parts", () => {
  const verifyPartition = (
    entries: readonly (readonly [part: number, parts: number])[],
    totals: readonly number[],
  ) => {
    const counts = new Set(entries.map(([, parts]) => parts));
    expect(counts.size).toBe(1);
    const [parts] = counts;
    expect(parts).toBeDefined();
    if (parts === undefined) return;
    expect(entries.map(([part]) => part).sort((a, b) => a - b)).toEqual(
      Array.from({ length: parts }, (_, i) => i + 1),
    );
    for (const total of totals) {
      const covered: number[] = [];
      for (const [part] of entries) {
        const { from, to } = sweepRange(total, part, parts);
        expect(to - from + 1).toBeGreaterThan(0);
        for (let at = from; at <= to; at += 1) covered.push(at);
      }
      expect(covered).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    }
  };

  for (const making of ["new", "copy", "rebuild"] as const) {
    for (const mode of ["once", "stays"] as const) {
      const entries = SWEEPS.filter(
        ([, , , m, mo]) => m === making && mo === mode,
      ).map(([, , , , , part, parts]) => [part, parts] as const);
      verifyPartition(entries, [2, 3, 51, 127, 142, 225, 300, 501]);
    }
  }

  const expectedMinPlaces: Readonly<Record<Beside, number>> = {
    nothing: 20,
    copy: 100,
    "older-copy": 100,
  };
  for (const beside of ["nothing", "copy", "older-copy"] as const) {
    const files: readonly Exclude<Target, "all">[] =
      beside === "nothing" ? ["log"] : ["log", "copy"];
    const ofBeside = READ_SWEEPS.filter(([, b]) => b === beside);
    expect(ofBeside.reduce((sum, [, , , , , p]) => sum + p, 0)).toBe(
      expectedMinPlaces[beside],
    );
    expect(new Set(ofBeside.map(([, , file]) => file))).toEqual(new Set(files));
    for (const file of files) {
      const entries = ofBeside
        .filter(([, , f]) => f === file)
        .map(([, , , part, parts]) => [part, parts] as const);
      verifyPartition(entries, [2, 3, 70, 82, 84, 85, 115, 200, 501]);
    }
  }

  expect(() => sweepRange(0, 1, 1)).toThrow();
  expect(() => sweepRange(1, 1, 2)).toThrow();
});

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
  "a disk that is full %s any write while it makes %s can be repaired by making room%s",
  async (
    _,
    __,
    ___,
    making: Making,
    mode: Mode,
    part: number,
    parts: number,
  ) => {
    const { points, from, to, refused, unrepaired } = await outcomeOf<Outcome>(
      "full-disk-process.ts",
      making,
      mode,
      String(part),
      String(parts),
    );
    expect(unrepaired).toEqual([]);
    // The disk was full, and the command said so.
    expect(points).toBeGreaterThan(50);
    expect({ from, to }).toEqual(sweepRange(points, part, parts));
    const swept = to - from + 1;
    expect(swept).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(swept / 2);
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
    const { swept, starts } = await outcomeOf<FailedSweep>(
      "failed-flush-process.ts",
      "flush",
      beside,
      "all",
      "1",
      "1",
    );
    expect(swept).toHaveLength(1);
    const [range] = swept;
    expect(range).toBeDefined();
    if (range === undefined) return;
    expect(starts.length).toBe(range.calls);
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

/** What a refusal says when a read that failed once could be its only reason. */
const SAYS_ONCE_MORE =
  /Error: log-(unavailable: .*Check the disk.* run this again|[a-z-]+: \S+: one failed read of the disk can look the same as a damaged file.* First check the disk, and run this once more\. Only if it says the same again, go on with this: )/;

withFullDisk.each(READ_SWEEPS)(
  "a start of a log with %s that meets one failed read says to run it once more, and the next one serves",
  async (_, beside: Beside, target, part, parts, places) => {
    const { swept, starts } = await outcomeOf<FailedSweep>(
      "failed-flush-process.ts",
      "read",
      beside,
      target,
      String(part),
      String(parts),
    );
    expect(swept).toHaveLength(1);
    const [range] = swept;
    expect(range).toBeDefined();
    if (range === undefined) return;
    expect(range.file).toBe(target);
    expect({ from: range.from, to: range.to }).toEqual(
      sweepRange(range.calls, part, parts),
    );
    expect(starts.length).toBe(range.to - range.from + 1);
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.filter(({ next }) => next !== undefined)).toEqual([]);
    // As long as the disk goes on refusing, the start after it is refused too.
    const lasting = starts.flatMap(({ always }) => (always ? [always] : []));
    expect(lasting.length).toBeGreaterThan(0);
    expect(lasting.filter(([, again]) => !again)).toEqual([]);
    const ofLog = starts
      .flatMap(({ refused, always }) => [refused, ...(always ?? [])])
      .filter((refusal) => /\blog-[a-z]/.test(refusal ?? ""));
    expect(ofLog.filter((says) => !SAYS_ONCE_MORE.test(says ?? ""))).toEqual(
      [],
    );
    expect(ofLog.length).toBeGreaterThan(places);
  },
  110_000,
);

withFullDisk.each([
  ["log beside an older copy", "log", "older-copy", "only the log holds"],
  ["copy of a whole log", "copy", "copy", "make the copy again"],
] as const)(
  "a damaged %s stays refused when a read fails too, and no step is named without a second look",
  async (_, damaged, beside: Beside, step) => {
    const { swept, starts } = await outcomeOf<FailedSweep>(
      "failed-flush-process.ts",
      `read-bad-${damaged}`,
      beside,
      "all",
      "1",
      "1",
    );
    expect(swept.map(({ file }) => file)).toEqual(["log", "copy"]);
    expect(starts.length).toBe(
      swept.reduce((sum, { calls }) => sum + calls, 0),
    );
    expect(starts.length).toBeGreaterThan(50);
    for (const { refused, always, next } of starts) {
      expect(refused).toMatch(SAYS_ONCE_MORE);
      for (const says of always ?? []) expect(says).toMatch(SAYS_ONCE_MORE);
      expect(next).toContain(step);
    }
  },
  110_000,
);

test("a refusal names damage plainly where no failed read can be its reason", () => {
  const path = join(directory, "damaged.sqlite");
  const refusalAfter = (damage: (file: Buffer) => void) => {
    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(path + suffix, { force: true });
    createSqliteRecoveryLog(path, "hub", ["work"]);
    const file = readFileSync(path);
    damage(file);
    writeFileSync(path, file);
    try {
      openSqliteRecoveryLog(path)[Symbol.dispose]();
    } catch (error) {
      if (error instanceof RecoveryLogFault) return error;
    }
    throw new Error("the damaged log was not refused");
  };
  const noDatabase = refusalAfter((file) => file.fill("text"));
  expect(noDatabase.code).toBe("log-invalid");
  expect(Refusal.log(noDatabase).message).not.toContain("run this once more");
  // SQLite says the same of these pages as of a read that failed.
  const badPages = refusalAfter((file) => file.fill(0x5a, 4096));
  expect(badPages.code).toBe("log-invalid");
  // `rehearse-restore` names the original of the copy that it read.
  const original = new RecoveryLogFault(badPages.code, "original", badPages);
  for (const fault of [badPages, original])
    expect(Refusal.log(fault).message).toContain("run this once more");
});

test("rebuild-log names a copy that is certainly no log plainly", async () => {
  const lost = join(directory, "lost.sqlite");
  const copy = join(directory, "only-copy.sqlite");
  const refusalOf = async (damage: (file: Buffer) => void) => {
    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(copy + suffix, { force: true });
    createSqliteRecoveryLog(copy, "hub", ["work"]);
    const file = readFileSync(copy);
    damage(file);
    writeFileSync(copy, file);
    const fault = await rebuildSqliteRecoveryLog(lost, copy, "hub").then(
      () => undefined,
      (error) => error,
    );
    if (fault instanceof RecoveryLogFault) return Refusal.rebuild(fault);
    throw new Error("the damaged copy was not refused");
  };
  const noDatabase = await refusalOf((file) => file.fill("text"));
  expect(noDatabase.message).toContain("log-invalid");
  expect(noDatabase.message).not.toContain("run this once more");
  // These pages can also be a read that failed.
  const badPages = await refusalOf((file) => file.fill(0x5a, 4096));
  expect(badPages.message).toContain("run this once more");
});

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
