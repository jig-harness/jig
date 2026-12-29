// A write error at a flush of the recovery log without a copy, and then a
// power cut during the next start. Either that Hub starts with every
// acknowledged change, or it refuses and names a step that works.
// Copied-log, synchronous-copy, and database-log flush failures live in
// lost-flush-copied-log.test.ts, lost-flush-copy.test.ts, and
// lost-flush-database.test.ts so shards run them in parallel.
import { expect } from "bun:test";
import {
  expectAllCutsLoseNothing,
  forEachCut,
  onLinux,
  summary,
  useLostFlushRunner,
} from "./lost-flush-runner.ts";

useLostFlushRunner();

onLinux(
  "a write error in the log without a copy and a power cut in the next start lose nothing",
  () => expectAllCutsLoseNothing([false, "log"]),
  120_000,
);

onLinux(
  "a log that lost its end and has no copy never starts with a change missing",
  async () => {
    const refusals = new Set<string | number>();
    await forEachCut([false, "log"], true, (cut, outcome) => {
      refusals.add(summary(outcome, cut));
      if ("refused" in outcome)
        expect(outcome.message).toMatch(/set up a new Hub|put back a backup/);
    });
    refusals.delete(0);
    expect(refusals).toContain("log-older");
    for (const refusal of refusals) expect(refusal).toBeString();
  },
  120_000,
);
