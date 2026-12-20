import { expect, test } from "bun:test";
import {
  copyFileSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";

test("installed private poller restarts with the identical pending batch on either side of hub acceptance", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "integration-restart-"));
  try {
    await buildPackage(
      join(import.meta.dirname, "../.."),
      "packages/integration",
      join(cwd, "installed"),
    );
    copyFileSync(
      join(import.meta.dirname, "integration-restart-fixture.ts"),
      join(cwd, "run.ts"),
    );
    const env = installEnv(cwd, join(cwd, "denied.log"));
    for (const phase of ["before", "accepted", "resume"]) {
      const result = Bun.spawnSync(
        [process.execPath, "--no-env-file", "--no-install", "run.ts", phase],
        { cwd, env, timeout: 5000, stdout: "pipe", stderr: "pipe" },
      );
      if (phase === "resume") expectSpawnExit(result, 0, phase);
      else {
        expectSpawnKilled(result, phase);
        expect(result.signalCode).toBe("SIGKILL");
      }
    }
    const attempts = readFileSync(join(cwd, "attempts"), "utf8")
      .trim()
      .split("\n");
    expect(attempts).toHaveLength(4);
    expect(
      readdirSync(cwd).filter((name) => name.startsWith("receipt-")),
    ).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
    expect(attempts[1]).toBe(attempts[2]);
    expect(
      attempts.map((line) => JSON.parse(line).payload.observations[0].itemId),
    ).toEqual(["first", "first", "first", "second"]);
    expect(
      JSON.parse(readFileSync(join(cwd, "checkpoint"), "utf8")).cursor,
    ).toBe("end");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
