// A write error at a flush of the recovery log's synchronous copy, and then a
// power cut during the next start or rebuild-log. Split from lost-flush.test.ts
// so shards run recovery-log, copy, and database flush tests in parallel.
import { expect } from "bun:test";
import { linkSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Outcome } from "./lost-flush-hub.ts";
import {
  expectAllCutsLoseNothing,
  expectFilteredCutsLoseNothing,
  forEachCut,
  onLinux,
  run,
  summary,
  useLostFlushRunner,
} from "./lost-flush-runner.ts";

useLostFlushRunner();

for (const [name, setup, command] of [
  ["the synchronous copy", [true, "copy"], "cuts"],
  ["a copy that then lags behind", [true, "copy"], "cuts-lagging"],
] as const)
  onLinux(
    `a write error in ${name} and a power cut in the next start lose nothing`,
    () => expectAllCutsLoseNothing(setup, command),
    120_000,
  );

onLinux(
  "a copy that a power cut damaged refuses beside its whole log, and the step it names brings back every change",
  async () => {
    const setup = [true, "copy"] as const;
    let damaged = 0;
    await forEachCut(
      setup,
      true,
      async (cut, outcome, directory) => {
        if (!("refused" in outcome)) {
          expect(summary(outcome, cut)).toBe(0);
          return;
        }
        damaged += 1;
        const copy = join(directory, "copy.sqlite");
        expect(outcome.refused).toBe("log-invalid");
        expect(outcome.message).toStartWith(`log-invalid: ${copy}: `);
        expect(outcome.message).toContain("main.js provision");
        expect(outcome.message).not.toContain("rebuild-log");
        // The next cut needs the very file that is moved away.
        linkSync(copy, join(directory, "kept"));
        const after = await run<Outcome>("remake-copy", directory, setup);
        expect(summary(after, cut)).toBe(0);
        renameSync(join(directory, "kept"), copy);
      },
      "cuts-lagging",
    );
    expect(damaged).toBeGreaterThan(0);
  },
  120_000,
);

onLinux(
  "a write error in the synchronous copy and a power cut while rebuild-log folds it lose nothing",
  () =>
    expectFilteredCutsLoseNothing(
      [true, "copy"],
      "cuts-of-rebuild",
      "restore",
      // The copy is folded once the new log is in its place.
      (cut) => !cut.neverWrittenAgain && "log.sqlite" in cut.files,
      5,
    ),
  120_000,
);
