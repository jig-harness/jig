/** The command that says whether a machine confines a check, as a person runs it. */
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { STAGE_SCOPE_ENV } from "./staging.ts";
import {
  confinementSuite,
  newStageScope,
  removeStageScope,
  TIMEOUT,
  watchTraces,
} from "./test-confinement.ts";
import { scratch } from "./test-repo.ts";

const { confinedTest, runner, examination } =
  await confinementSuite("verify-host");

/** Run the command in the environment `env`. */
function verify(args: string[], env: Record<string, string | undefined>) {
  const child = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "verify-host.ts"), ...args],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
}

test("an argument it does not know is a usage error", () => {
  for (const argument of ["--quick", "now"]) {
    const result = verify([argument], process.env);
    expectSpawnExit(result, 2);
    expect(result.stderr).toContain(
      "usage: bun tools/procedures/verify-host.ts",
    );
    expect(result.stdout).toBe("");
  }
});

test(
  "a machine without a service manager to bound a check is refused, with the reason",
  () => {
    const result = verify([], {
      ...process.env,
      XDG_RUNTIME_DIR: scratch("no-manager"),
    });
    expectSpawnExit(result, 1);
    expect(result.stdout).toMatch(/^refused: \S/);
  },
  TIMEOUT,
);

confinedTest(
  "a machine that confines a check says so after every probe, and nothing is left on it",
  async () => {
    const scope = newStageScope();
    const nothingLeft = watchTraces(scope);
    try {
      const result = verify([], {
        HOME: homedir(),
        NODE_ENV: "test",
        // No search path: the programs it runs are the system's own.
        PATH: "/nonexistent",
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        [STAGE_SCOPE_ENV]: scope,
      });
      expectSpawnExit(result, 0);
      const lines = result.stdout.trim().split("\n");
      expect(lines.slice(0, -1).map((line) => line.split(":")[0])).toEqual(
        examination.probes.map(({ name }) => `denied  ${name}`),
      );
      expect(lines.at(-1)).toStartWith("confined: ");
      expect(lines.at(-1)).toContain(runner().identity);
      await nothingLeft();
    } finally {
      removeStageScope(scope);
    }
  },
  TIMEOUT,
);
