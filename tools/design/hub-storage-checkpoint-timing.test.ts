import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import { runCommits } from "../../packages/hub/src/storage/origin.ts";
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
  "a local commit and its checkpoint each account for their own time",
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
      { name: "storage.local-commit", milliseconds: 200, rows: 0, bytes: 0 },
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
  const run = Database.prototype.run;
  const query = Database.prototype.query;
  const charge = (db: Database, statement: string) => {
    if (!armed || !isLogFile(db)) return;
    statements.push(statement);
    time += delay(statement);
  };
  using _runs = spyOn(Database.prototype, "run").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["run"]>
  ) {
    charge(this, args[0]);
    return run.apply(this, args);
  } as Database["run"]);
  using _queries = spyOn(Database.prototype, "query").mockImplementation(
    function (this: Database, statement: string) {
      charge(this, statement);
      return query.call(this, statement);
    } as Database["query"],
  );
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

test("lock wait, flush and fold of one append are told apart and add up in Health", async () => {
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
  // Health shows the whole pause, not one of its parts.
  expect(worst).toMatchObject({ name: "loop.combined", milliseconds: 400 });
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
      { name: "storage.local-commit", milliseconds: 150, rows: 0, bytes: 0 },
      { name: "storage.run-file-flush", milliseconds: 250, rows: 0, bytes: 0 },
    ]);
  },
);
