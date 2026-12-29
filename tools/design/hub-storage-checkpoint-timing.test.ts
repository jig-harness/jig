import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import { runCommits } from "../../packages/hub/src/storage/origin.ts";
import { entry } from "../packages/recovery-log/sqlite-process.ts";
import { grant, onPostgres } from "./hub-storage-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test.skipIf(onPostgres)(
  "the SQLite checkpoint is measured apart from its caller",
  () => {
    using fixture = recoveryFixture();
    const queries = fixture.db.query.bind(fixture.db);
    let time = 0;
    using trackedQueries = spyOn(fixture.db, "query").mockImplementation(
      (query) => {
        if (query === "PRAGMA wal_checkpoint(TRUNCATE)") time += 150;
        return queries(query);
      },
    );
    const samples: LoopStall[] = [];
    using _stalls = enableLoopStalls({
      now: () => time,
      emit: (sample) => samples.push(sample),
      schedule: () => () => undefined,
    });
    observeLoopPass("request.authenticate", () => {
      time += 10;
      runCommits(fixture.db, fixture.config.databasePath, 2, undefined);
    });
    _stalls[Symbol.dispose]();
    expect(trackedQueries).toHaveBeenCalledWith(
      "PRAGMA wal_checkpoint(TRUNCATE)",
    );
    expect(samples).toEqual([
      { name: "storage.wal-checkpoint", milliseconds: 150, rows: 0, bytes: 0 },
    ]);
  },
);

test.skipIf(onPostgres)(
  "a local commit's flush and its checkpoint each account for their own time",
  () => {
    using fixture = recoveryFixture();
    const { db } = fixture;
    const file = runCommits(db, fixture.config.databasePath, 2, undefined);
    const run = db.run.bind(db);
    const query = db.query.bind(db);
    let time = 0;
    using runs = spyOn(db, "run").mockImplementation(
      (statement, ...bindings) => {
        if (statement === "COMMIT") time += 200;
        return run(statement, ...bindings);
      },
    );
    using queries = spyOn(db, "query").mockImplementation((statement) => {
      if (statement === "PRAGMA wal_checkpoint(TRUNCATE)") time += 300;
      return query(statement);
    });
    const samples: LoopStall[] = [];
    {
      using _stalls = enableLoopStalls({
        now: () => time,
        emit: (sample) => samples.push(sample),
      });
      observeLoopPass("request.authenticate", () => {
        db.run("BEGIN IMMEDIATE");
        expect(file.commit()).toBe(0);
      });
    }
    expect(runs).toHaveBeenCalledWith("COMMIT");
    expect(queries).toHaveBeenCalledWith("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(samples.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "storage.local-flush", milliseconds: 200, rows: 0, bytes: 0 },
      { name: "storage.wal-checkpoint", milliseconds: 300, rows: 0, bytes: 0 },
    ]);
  },
);

test("a recovery append attributes synchronous work and leaves asynchronous wait out", async () => {
  using fixture = recoveryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let time = 0;
  let appends = 0;
  using hub = await open(fixture, {
    log: {
      ...fixture.anchor,
      async append(request) {
        appends++;
        time += 400;
        entered.resolve();
        await release.promise;
        return fixture.anchor.append(request);
      },
    },
  });
  const samples: LoopStall[] = [];
  {
    using _stalls = enableLoopStalls({
      now: () => time,
      emit: (sample) => samples.push(sample),
    });
    const pending = observeLoopPass("source-refresh", () =>
      hub.recordDirectoryGrant(grant),
    );
    await entered.promise;
    time += 5_000;
    release.resolve();
    expect(await pending).toEqual({ ok: true, changed: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(_stalls.worst()).toMatchObject({
      name: "storage.recovery-append",
      milliseconds: 400,
      rows: 5,
    });
  }
  expect(appends).toBe(1);
  expect(samples).toEqual([
    { name: "storage.recovery-append", milliseconds: 400, rows: 0, bytes: 0 },
  ]);
});

const isLogFile = (db: Database) => db.filename.endsWith("anchor.sqlite");

/** Call `charge` for every statement of any connection, before it runs. */
function chargeStatements(
  charge: (db: Database, statement: string) => void,
): Disposable {
  const { run, query } = Database.prototype;
  const spies = new DisposableStack();
  spies.use(
    spyOn(Database.prototype, "run").mockImplementation(function (
      this: Database,
      ...args: Parameters<Database["run"]>
    ) {
      charge(this, args[0]);
      return run.apply(this, args);
    } as Database["run"]),
  );
  spies.use(
    spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      statement: string,
    ) {
      charge(this, statement);
      return query.call(this, statement);
    } as Database["query"]),
  );
  return spies;
}

/** Append one decision to the real SQLite recovery log. `delay` returns the
 * milliseconds that one statement of the log's file takes. */
async function timedAppend(
  delay: (statement: string) => number,
  options: { readonly firstWrite?: boolean } = {},
) {
  using fixture = recoveryFixture();
  using hub = await open(fixture);
  // Every later write of a run folds only when the log is full.
  let next = grant;
  if (!options.firstWrite) {
    expect(await hub.recordDirectoryGrant(grant)).toMatchObject({ ok: true });
    next = { ...grant, revision: grant.revision + 1 };
  }
  let time = 0;
  let armed = false;
  const statements: string[] = [];
  using _charged = chargeStatements((db, statement) => {
    if (!armed || !isLogFile(db)) return;
    statements.push(statement);
    time += delay(statement);
  });
  const samples: LoopStall[] = [];
  let worst: LoopStall | null = null;
  {
    using stalls = enableLoopStalls({
      now: () => time,
      emit: (sample) => samples.push(sample),
    });
    armed = true;
    const recorded = await observeLoopPass("source-refresh", () =>
      hub.recordDirectoryGrant(next),
    );
    armed = false;
    expect(recorded).toEqual({ ok: true, changed: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    worst = stalls.worst();
  }
  return { samples, worst, statements };
}

const once = (statement: string, milliseconds: number) => {
  let left = 1;
  return (seen: string) =>
    seen === statement && left-- > 0 ? milliseconds : 0;
};

test("waiting for the recovery log's write lock has its own name", async () => {
  const { samples, worst, statements } = await timedAppend(
    once("BEGIN IMMEDIATE", 250),
  );
  expect(statements).toContain("BEGIN IMMEDIATE");
  expect(samples).toEqual([
    {
      name: "storage.recovery-lock-wait",
      milliseconds: 250,
      rows: 0,
      bytes: 0,
    },
  ]);
  expect(worst).toMatchObject({
    name: "storage.recovery-lock-wait",
    milliseconds: 250,
  });
});

test("the recovery log's flush at COMMIT has its own name", async () => {
  const { samples, worst, statements } = await timedAppend(once("COMMIT", 200));
  expect(statements).toContain("COMMIT");
  expect(samples).toEqual([
    { name: "storage.recovery-flush", milliseconds: 200, rows: 0, bytes: 0 },
  ]);
  expect(worst).toMatchObject({
    name: "storage.recovery-flush",
    milliseconds: 200,
  });
});

test("folding the recovery log has its own name", async () => {
  const { samples, worst, statements } = await timedAppend(
    once("PRAGMA wal_checkpoint(PASSIVE)", 300),
    { firstWrite: true },
  );
  expect(statements).toContain("PRAGMA wal_checkpoint(PASSIVE)");
  expect(samples).toEqual([
    { name: "storage.recovery-fold", milliseconds: 300, rows: 0, bytes: 0 },
  ]);
  expect(worst).toMatchObject({
    name: "storage.recovery-fold",
    milliseconds: 300,
  });
});

test("lock wait, commit and fold of one append are told apart, and the loop runs before the fold", async () => {
  const lock = once("BEGIN IMMEDIATE", 150);
  const flush = once("COMMIT", 120);
  const fold = once("PRAGMA wal_checkpoint(PASSIVE)", 130);
  const { samples, worst } = await timedAppend(
    (statement) => lock(statement) + flush(statement) + fold(statement),
    { firstWrite: true },
  );
  expect(samples.map(({ name }) => name).sort()).toEqual([
    "storage.recovery-flush",
    "storage.recovery-fold",
    "storage.recovery-lock-wait",
  ]);
  // Health shows the longest pause. The flush, which the loop does not wait
  // for, lies between the commit and the fold.
  expect(worst).toMatchObject({ name: "loop.combined", milliseconds: 270 });
});

test.skipIf(onPostgres)(
  "the run file's flush is measured apart from the local commit",
  () => {
    using fixture = recoveryFixture();
    const { db, config } = fixture;
    const file = runCommits(db, config.databasePath, 2, undefined);
    const run = db.run.bind(db);
    const openFile = fs.openSync;
    const fsync = fs.fsyncSync;
    const runFiles = new Set<number>();
    let time = 0;
    using _runs = spyOn(db, "run").mockImplementation(
      (statement, ...bindings) => {
        if (statement === "COMMIT") time += 150;
        return run(statement, ...bindings);
      },
    );
    using _opens = spyOn(fs, "openSync").mockImplementation((...args) => {
      const opened = openFile(...args);
      if (String(args[0]) === `${config.databasePath}-run`)
        runFiles.add(opened);
      return opened;
    });
    using fsyncs = spyOn(fs, "fsyncSync").mockImplementation((descriptor) => {
      if (runFiles.has(descriptor)) time += 250;
      return fsync(descriptor);
    });
    const samples: LoopStall[] = [];
    {
      using _stalls = enableLoopStalls({
        now: () => time,
        emit: (sample) => samples.push(sample),
      });
      observeLoopPass("request.authenticate", () => {
        db.run("BEGIN IMMEDIATE");
        expect(file.commit()).toBe(0);
      });
    }
    expect(fsyncs).toHaveBeenCalled();
    expect(runFiles.size).toBe(1);
    expect(
      samples
        .filter(({ name }) => name !== "storage.wal-checkpoint")
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "storage.local-flush", milliseconds: 150, rows: 0, bytes: 0 },
      { name: "storage.run-file-flush", milliseconds: 250, rows: 0, bytes: 0 },
    ]);
  },
);

/** Append to a log that has a synchronous copy. `delay` returns the
 * milliseconds that one statement takes on the log's or the copy's file. */
async function timedMirroredAppend(
  delay: (file: "log" | "copy", statement: string) => number,
  options: { readonly firstWrite?: boolean } = {},
) {
  const directory = fs.mkdtempSync(join(tmpdir(), "jig-copy-timing-"));
  try {
    const path = join(directory, "log.sqlite");
    const copyPath = join(directory, "copy.sqlite");
    createSqliteRecoveryLog(path, "hub", ["work"]);
    createSqliteRecoveryCopy(path, copyPath);
    using log = openSqliteRecoveryLog(path, { copyPath });
    let head = EMPTY_RECOVERY_CHECKPOINT;
    if (!options.firstWrite) {
      const first = await log.append(entry("first", head));
      if (!first.ok) throw new Error(first.code);
      head = first.value;
    }
    let time = 0;
    using _charged = chargeStatements((db, statement) => {
      time += delay(
        db.filename.endsWith("copy.sqlite") ? "copy" : "log",
        statement,
      );
    });
    const samples: LoopStall[] = [];
    let worst: LoopStall | null = null;
    {
      using stalls = enableLoopStalls({
        now: () => time,
        emit: (sample) => samples.push(sample),
      });
      const appended = await observeLoopPass("source-refresh", () =>
        log.append(entry("next", head)),
      );
      expect(appended).toMatchObject({ ok: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      worst = stalls.worst();
    }
    return {
      samples: samples
        .map(({ name, milliseconds }) => [name, milliseconds] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
      worst,
    };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

for (const [statement, logName, copyName, firstWrite] of [
  [
    "BEGIN IMMEDIATE",
    "storage.recovery-lock-wait",
    "storage.recovery-copy-lock-wait",
    false,
  ],
  ["COMMIT", "storage.recovery-flush", "storage.recovery-copy-flush", false],
  [
    "PRAGMA wal_checkpoint(PASSIVE)",
    "storage.recovery-fold",
    "storage.recovery-copy-fold",
    true,
  ],
] as const)
  test(`a slow copy is told apart from the log at ${statement}`, async () => {
    const onCopy = once(statement, 250);
    const copy = await timedMirroredAppend(
      (file, seen) => (file === "copy" ? onCopy(seen) : 0),
      { firstWrite },
    );
    expect(copy.samples).toEqual([[copyName, 250]]);
    expect(copy.worst).toMatchObject({ name: copyName, milliseconds: 250 });

    const slowLog = once(statement, 150);
    const slowCopy = once(statement, 250);
    const both = await timedMirroredAppend(
      (file, seen) => (file === "copy" ? slowCopy(seen) : slowLog(seen)),
      { firstWrite },
    );
    expect(both.samples).toEqual([
      [copyName, 250],
      [logName, 150],
    ]);
    // Health shows the longest pause. The copy commits once the log is on the
    // disk, so the loop runs between their commits.
    expect(both.worst).toMatchObject(
      statement === "COMMIT"
        ? { name: copyName, milliseconds: 250 }
        : { name: "loop.combined", milliseconds: 400 },
    );
  });
