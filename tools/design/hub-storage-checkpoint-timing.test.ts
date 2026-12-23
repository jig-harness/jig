import { expect, spyOn, test } from "bun:test";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import { runCommits } from "../../packages/hub/src/storage/origin.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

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
