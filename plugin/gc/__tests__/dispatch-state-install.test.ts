/**
 * `jig gc install` keeps the scheduled job on a machine whose dispatcher
 * keeps a state database, since only gc bounds it, and machine-wide removal
 * withdraws the dispatch-state kind with the other machine kinds.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump } from "../../shared/yaml.ts";

const JIG = resolve(import.meta.dir, "../../jig.ts");

let root: string;
let home: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gc-dispatch-state-install-"));
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(join(home, ".jig"), { recursive: true });
  mkdirSync(repo);
  expectSpawnExit(Bun.spawnSync(["git", "init", "-q", repo]), 0);
  writeFileSync(
    join(home, ".jig", "jig.yaml"),
    dump({ gc: { repositories: [] } }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Give the machine a dispatcher's state database. */
function dispatching(): void {
  const dir = join(home, ".local", "state", "jig", "dispatch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.sqlite"), "");
}

/** A previewing `jig gc install --uninstall` run; it changes neither the file nor the scheduler. */
function preview(args: string[]): string {
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${join(dirname(JIG), "gc", "bunfig.toml")}`,
      JIG,
      "gc",
      "install",
      "--repo",
      repo,
      "--uninstall",
      ...args,
    ],
    {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        JIG_HOME: join(home, ".jig"),
        RESOURCE_LOCK_BYPASS: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    },
  );
  expectSpawnExit(done, 0);
  return done.stdout.toString();
}

test("a machine with no dispatcher state and no entries loses the job", () => {
  expect(preview([])).toContain("job is removed");
});

test("a dispatching machine keeps the job with no repository entries", () => {
  dispatching();
  expect(preview([])).not.toContain("job is removed");
});

test("machine-wide removal withdraws the dispatch-state kind", () => {
  dispatching();
  const text = preview(["--machine"]);
  expect(text).toContain("job is removed");
  expect(text).toMatch(/disabled:\n\s+- dispatch-state\n/);
});
