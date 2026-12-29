// A write error at a flush of the recovery log beside its synchronous copy,
// and then a power cut during the next start or before the next start with a
// new copy. Split from lost-flush.test.ts so shards run alone-log and
// copied-log flush tests in parallel.
import { expect } from "bun:test";
import { linkSync, renameSync, statSync } from "node:fs";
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

onLinux(
  "a write error in the log beside a synchronous copy and a power cut in the next start lose nothing",
  () => expectAllCutsLoseNothing([true, "log"]),
  120_000,
);

onLinux(
  "a log that lost its end refuses beside its copy, and rebuild-log brings back every change",
  async () => {
    const setup = [true, "log"] as const;
    const rebuilt = new Set<string>();
    await forEachCut(setup, true, async (cut, outcome, directory) => {
      if (!("refused" in outcome)) {
        expect(summary(outcome, cut)).toBe(0);
        return;
      }
      expect(outcome.message).toContain("main.js rebuild-log");
      if (rebuilt.has(outcome.refused)) return;
      rebuilt.add(outcome.refused);
      // The next cut needs the very file that the rebuilding moves away.
      const log = join(directory, "log.sqlite");
      const { ino } = statSync(log);
      linkSync(log, join(directory, "kept"));
      const after = await run<Outcome>("rebuild-and-restore", directory, setup);
      expect(summary(after, cut)).toBe(0);
      renameSync(join(directory, "kept"), log);
      expect(statSync(log).ino).toBe(ino);
    });
    expect([...rebuilt].sort()).toEqual(["log-behind-copy", "log-invalid"]);
  },
  120_000,
);

onLinux(
  "a write error in the log, a new synchronous copy and a power cut before the next start lose nothing",
  () =>
    expectFilteredCutsLoseNothing(
      [true, "log"],
      "cuts-of-new-copy",
      "start",
      (cut) =>
        !cut.neverWrittenAgain &&
        "copy.sqlite" in cut.files &&
        cut.noted.includes("copy.sqlite"),
      0,
    ),
  60_000,
);
