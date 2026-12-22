/**
 * drive-pr suite: the driver's read of a head a CI pass stood down on, and
 * the thread scope a drive hands its passes.
 */

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  namedThreads,
  standDownReadOf,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/stand-down-read.ts";

const HEAD = "a".repeat(40);
const report = (value: unknown, code = 0) => ({
  stdout: JSON.stringify(value),
  code,
  timedOut: false,
});

describe("standDownReadOf", () => {
  it("finds review work only in ROUND_READY on the same head", () => {
    const ready = {
      state: "ROUND_READY",
      head: { api: HEAD },
      work: { unresolvedThreadKeys: ["PRRT_a"] },
    };
    expect(standDownReadOf(report(ready), HEAD)).toEqual({
      reviewWork: true,
      state: "ROUND_READY",
      threads: ["PRRT_a"],
    });
    expect(
      standDownReadOf(report({ ...ready, head: { api: "b".repeat(40) } }), HEAD)
        .reviewWork,
    ).toBe(false);
    expect(
      standDownReadOf(report({ ...ready, state: "CONVERGED" }, 3), HEAD),
    ).toEqual({ reviewWork: false, state: "CONVERGED", threads: ["PRRT_a"] });
  });

  it("names why a read printed no report", () => {
    expect(
      standDownReadOf({ stdout: "", code: 1, timedOut: false }, HEAD),
    ).toEqual({ reviewWork: false, state: "unreadable (exit 1)", threads: [] });
    expect(
      standDownReadOf({ stdout: "{", code: 124, timedOut: true }, HEAD).state,
    ).toBe("unreadable (timed out)");
  });
});

describe("namedThreads", () => {
  it("names at most five threads", () => {
    expect(namedThreads([])).toBe("none named");
    expect(namedThreads(["a", "b"])).toBe("a, b");
    expect(namedThreads(["a", "b", "c", "d", "e", "f", "g"])).toBe(
      "a, b, c, d, e and 2 more",
    );
  });
});

describe("thread scope", () => {
  const scope = join(
    import.meta.dir,
    "../../../packages/harness/src/skills/drive-pr/lib/thread-scope.ts",
  );
  /** Run the scope module in a child with `env`, printing what it reads. */
  const probe = (env: Record<string, string>) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const s = await import(${JSON.stringify(scope)});
        const before = s.inheritedBotsOnly();
        const stripped = "DRIVE_PR_BOTS_ONLY" in s.envWithoutThreadScope();
        s.exportThreadScope(false);
        console.log(JSON.stringify({ before, stripped, after: s.inheritedBotsOnly() }));`,
      ],
      { env: { PATH: process.env.PATH ?? "", ...env } },
    );
    const result = {
      exitCode: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
    expectSpawnExit(result, 0);
    return JSON.parse(result.stdout) as Record<string, boolean>;
  };

  it("narrows only under a drive, and can be stripped for a full count", () => {
    expect(probe({ DRIVE_PR_BOTS_ONLY: "1", DRIVE_PR_TARGET: "999" })).toEqual({
      before: true,
      stripped: false,
      after: false,
    });
    expect(probe({ DRIVE_PR_BOTS_ONLY: "1" }).before).toBe(false);
    expect(probe({ DRIVE_PR_TARGET: "999" }).before).toBe(false);
  });
});
