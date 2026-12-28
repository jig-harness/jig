/**
 * The attach fixture's environment: a clone's child processes inherit nothing
 * of a drive pass's own `JIG_DRIVE_PASS_` family, known or not.
 */
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { cleanEnv, makeClone } from "./attach-pr-fixtures.ts";

const PROBE = "ATTACH_FIXTURE_ENV_PROBE";
const INHERITED = {
  JIG_DRIVE_PASS_GUARD: "1",
  JIG_DRIVE_PASS_SHIM_DIR: "/nonexistent/shims",
  JIG_DRIVE_PASS_SHIM_DEPTH: "2",
  JIG_DRIVE_PASS_TOKEN: "secret",
  JIG_DRIVE_PASS_UNKNOWN_FUTURE: "x",
};

describe("cleanEnv", () => {
  test("drops every JIG_DRIVE_PASS_ variable and keeps the rest", () => {
    const env = cleanEnv({
      ...INHERITED,
      DRIVE_PR_TARGET: "7",
      GIT_DIR: "/x",
      JIG_UNRELATED_KEPT: "kept",
      HOME: "/h",
    });
    expect(env).toEqual({ JIG_UNRELATED_KEPT: "kept", HOME: "/h" });
  });
});

describe("makeClone", () => {
  test("called in a process that holds pass variables, the clone's environment has none", () => {
    const r = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "--timeout",
        "30000",
        import.meta.path,
        "-t",
        "probe: clone env",
      ],
      {
        env: { ...process.env, [PROBE]: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    );
    expectSpawnExit(r, 0, "bun test (probe)");
    expect(r.stderr.toString()).toContain("1 pass");
  });

  test.skipIf(process.env[PROBE] === undefined)("probe: clone env", () => {
    // The test preload removes a pass's variables, so this probe's own process
    // sets them once its preloads have run.
    Object.assign(process.env, INHERITED);
    expect(process.env.JIG_DRIVE_PASS_TOKEN).toBe("secret");
    const c = makeClone();
    try {
      expect(
        Object.keys(c.env).filter((k) => k.startsWith("JIG_DRIVE_PASS_")),
      ).toEqual([]);
    } finally {
      rmSync(c.root, { recursive: true, force: true });
    }
  });
});
