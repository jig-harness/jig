import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const root = resolve(import.meta.dir, "..", "..");
const command = (...args: string[]) =>
  Bun.spawnSync(
    [process.execPath, "tools/design/verify-hub-stack.ts", ...args],
    {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

test("requires exactly one experiment", () => {
  for (const args of [[], ["--resilience", "--anchor"]]) {
    const run = command(...args);
    expectSpawnExit(run, 2);
    expect(run.stderr.toString()).toContain("Choose one experiment.");
  }
});

test("rejects an absent observability bundle", () => {
  const run = command("--observability", "/definitely-not-a-hub-bundle");
  expectSpawnExit(run, 2);
  expect(run.stderr.toString()).toContain("ENOENT");
});

test("resilience model finds every planted counterexample", () => {
  const run = command("--resilience");
  expectSpawnExit(run, 0);
  expect(run.stdout.toString()).toContain("overwrite overlapping leases");
  expect(run.stdout.toString()).toContain("epoch stale close");
  expect(run.stdout.toString()).toContain("generation stale close");
  expect(run.stdout.toString()).toContain("expiry stale close");
});
