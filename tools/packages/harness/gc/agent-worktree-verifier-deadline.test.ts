/**
 * A verifier that outlives its deadline leaves the ignored file kept. This
 * waits for the real 30 s verifier limit, so it lives alone in its file.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  cleanupFixtures,
  gc,
  idle,
  line,
  setup,
} from "./agent-worktree-fixture.ts";

afterAll(cleanupFixtures);

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("worktrees the agent tool made", () => {
  test.skipIf(process.platform !== "linux")(
    "report keeps an ignored file when its verifier exceeds the deadline",
    () => {
      const f = setup(undefined, true);
      mkdirSync(join(f.tree, "output"));
      writeFileSync(join(f.tree, "output/generated"), "generated");
      writeFakeProgram(
        f.verifier,
        `#!${process.execPath}\nsetInterval(() => {}, 1_000);\n`,
      );
      idle(f);
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "timed-out" }],
        },
      });
    },
    60_000,
  );
});
