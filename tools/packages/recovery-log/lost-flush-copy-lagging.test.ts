// A write error at a flush of a synchronous copy that then lags behind its log,
// and a power cut during the next start. Split from lost-flush-copy.test.ts so
// gate shards run synchronous-copy and lagging-copy flush tests in parallel.
import { expect } from "bun:test";
import { linkSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Outcome } from "./lost-flush-hub.ts";
import {
  expectAllCutsLoseNothing,
  forEachCut,
  onLinux,
  run,
  summary,
  useLostFlushRunner,
} from "./lost-flush-runner.ts";

useLostFlushRunner();

onLinux(
  "a write error in a copy that then lags behind and a power cut in the next start lose nothing",
  () => expectAllCutsLoseNothing([true, "copy"], "cuts-lagging"),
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
