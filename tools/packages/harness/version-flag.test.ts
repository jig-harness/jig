// Scope: `jig --version` on a machine with no installation record prints what
// `jig version` prints, refuses extra arguments as `jig version` does, and is
// listed in `jig --help`.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { harnessEnv } from "./gc/harness-env.ts";

const HARNESS = resolve(
  import.meta.dir,
  "../../../packages/harness/src/main.ts",
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function run(root: string, args: string[]) {
  const home = join(root, "home");
  return Bun.spawnSync([process.execPath, "--no-env-file", HARNESS, ...args], {
    cwd: root,
    env: {
      ...harnessEnv(),
      HOME: home,
      JIG_HOME: join(home, ".jig"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("jig --version prints the same line as jig version and writes no installation record", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-version-"));
  roots.push(root);
  const version = run(root, ["version"]);
  const flag = run(root, ["--version"]);
  expectSpawnExit(version, 0, "jig version");
  expectSpawnExit(flag, 0, "jig --version");
  expect(flag.stdout.toString()).toBe(version.stdout.toString());
  expect(flag.stdout.toString()).toMatch(
    /^jig \d+\.\d+\.\d+ \(protocol \d+\)\n$/,
  );
  expect(flag.stderr.toString()).toBe("");
  expect(
    existsSync(join(root, "home", ".jig", "harness", "installation.json")),
  ).toBe(false);
});

test("jig --version extra is refused with exit 2 as jig version extra is", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-version-extra-"));
  roots.push(root);
  const version = run(root, ["version", "extra"]);
  const flag = run(root, ["--version", "extra"]);
  expectSpawnExit(version, 2, "jig version extra");
  expectSpawnExit(flag, 2, "jig --version extra");
  expect(flag.stdout.toString()).toBe("");
  expect(flag.stderr.toString()).toBe(version.stderr.toString());
});

test("jig --help lists --version", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-version-help-"));
  roots.push(root);
  const help = run(root, ["--help"]);
  expectSpawnExit(help, 0, "jig --help");
  expect(help.stderr.toString()).toBe("");
  expect(help.stdout.toString()).toContain("--version");
});
