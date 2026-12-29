// A write error at a flush of the recovery log's synchronous copy, and then a
// power cut during the next start or rebuild-log. Lagging-copy cases live in
// lost-flush-copy-lagging.test.ts so gate shards run them in parallel.
import {
  expectAllCutsLoseNothing,
  expectFilteredCutsLoseNothing,
  onLinux,
  useLostFlushRunner,
} from "./lost-flush-runner.ts";

useLostFlushRunner();

onLinux(
  "a write error in the synchronous copy and a power cut in the next start lose nothing",
  () => expectAllCutsLoseNothing([true, "copy"], "cuts"),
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
