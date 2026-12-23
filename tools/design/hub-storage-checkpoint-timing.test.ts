import { expect, spyOn, test } from "bun:test";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import { runCommits } from "../../packages/hub/src/storage/origin.ts";
import { grant } from "./hub-storage-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test("the SQLite checkpoint is measured apart from its caller", () => {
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
});

test("a local commit and its checkpoint each account for their own time", () => {
  using fixture = recoveryFixture();
  const { db } = fixture;
  const file = runCommits(db, fixture.config.databasePath, 2, undefined);
  const run = db.run.bind(db);
  const query = db.query.bind(db);
  let time = 0;
  using runs = spyOn(db, "run").mockImplementation((statement, ...bindings) => {
    if (statement === "COMMIT") time += 200;
    return run(statement, ...bindings);
  });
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
});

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
