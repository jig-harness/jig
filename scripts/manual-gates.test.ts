import { afterAll, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { CATALOG } from "./change-areas.ts";
import { gateRun, plan, testStage } from "./gates.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]) {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, env: withoutLeakyGitEnv(process.env) },
  );
  expectSpawnExit(child, 0, args.join(" "));
}

function put(root: string, file: string, text = "export {};\n") {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "manual-gates-"));
  roots.push(root);
  put(root, ".config/jig.yaml", "gates:\n  dispatch_fast: false\n");
  copyFileSync(join(import.meta.dir, "..", CATALOG), join(root, CATALOG));
  put(root, "README.md", "old");
  put(root, "scripts/example.test.ts");
  put(root, "tools/example.test.ts");
  put(root, "tools/formal/example.test.ts");
  put(root, "plugin/skills/drive-pr/example.test.ts");
  put(root, "bunfig.toml", '[test]\npreload = ["./scripts/common.ts"]\n');
  put(root, "scripts/common.ts", 'import "./preloaded";');
  put(root, "scripts/preloaded.ts");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

const names = (run: ReturnType<typeof gateRun>) =>
  run.stages.map((s) => s.name);
const testNames = (run: ReturnType<typeof gateRun>) =>
  names(run).filter((n) => n.startsWith("bun run test"));
const full = (run: ReturnType<typeof gateRun>) =>
  expect(testNames(run)).toEqual(testNames(gateRun(false, "tests", ".", {})));

test("a manual docs change runs the fast checks without an empty test command", () => {
  const root = fixture();
  put(root, "README.md", "new");
  const run = gateRun(false, undefined, root, {});
  expect(names(run)).toEqual(
    plan(
      true,
      testStage([], () => []),
    ).map((s) => s.name),
  );
  expect(run.notes.join(" ")).toContain("docs");
});

test("manual gates include branch commits, staged deletions, edits and untracked files", () => {
  const root = fixture();
  put(root, "tools/added.ts");
  git(root, "add", ".");
  git(root, "commit", "-qm", "tool");
  git(root, "rm", "-q", "scripts/example.test.ts");
  put(root, "README.md", "changed");
  put(root, "plugin/skills/drive-pr/new.ts");
  const run = gateRun(false, undefined, root, {
    JIG_LAUNCH: "drive-pr 42 driver 1",
  });
  expect(run.dispatch).toBe(false);
  expect(run.notes.join(" ")).toContain("docs");
  expect(names(run)).toContain("bun run quality");
  expect(names(run)).toContain("bun run build");
  const tests = testNames(run);
  expect(tests).toHaveLength(1);
  expect(tests[0]).toContain("./scripts/");
  expect(tests[0]).toContain("./tools/");
  expect(tests[0]).toContain("./plugin/skills/drive-pr/");
  expect(tests[0]).not.toContain("./website/");
});

test("the touched area's suites run once, even with nested directories", () => {
  const root = fixture();
  put(root, "tools/formal/new.ts");
  const tests = testNames(gateRun(false, undefined, root, {}));
  expect(tests).toHaveLength(1);
  expect(tests[0]).toContain("./tools/");
  expect(tests[0]).not.toContain("./tools/formal/");
});

test("a changed test under a docs path still runs", () => {
  const root = fixture();
  put(root, "design/new.test.ts");
  expect(testNames(gateRun(false, undefined, root, {}))[0]).toContain(
    "./design/new.test.ts",
  );
});

test("no diff, unknown, deep, shared preload or unavailable base keeps full coverage", () => {
  const root = fixture();
  full(gateRun(false, undefined, root, {}));
  for (const file of ["unknown.xyz", "package.json", "scripts/preloaded.ts"]) {
    put(root, file, "export const x = 1;");
    full(gateRun(false, undefined, root, {}));
    rmSync(join(root, file));
    if (file.startsWith("scripts/")) git(root, "restore", file);
  }
  put(root, "README.md", "new");
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  full(gateRun(false, undefined, root, {}));
});

test("manual scoping respects explicit modes, CI, and a dispatched opt-out", () => {
  const root = fixture();
  put(root, "README.md", "new");
  full(gateRun(false, undefined, root, {}, true));
  full(gateRun(false, undefined, root, { CI: "true" }));
  full(
    gateRun(false, undefined, root, {
      JIG_LAUNCH: "20260101T000000Z-abcdef12",
    }),
  );
  expect(
    testNames(
      gateRun(false, undefined, root, { JIG_GATES_TEST_PATHS: "./tools/" }),
    )[0],
  ).toContain("./tools/");
  expect(
    testNames(
      gateRun(false, undefined, root, { JIG_GATES_TEST_SHARD: "1/2" }),
    )[0],
  ).toContain("--shard=1/2");
  expect(testNames(gateRun(true, undefined, root, {}))).toEqual([]);
  expect(names(gateRun(false, "tests", root, {}))).toHaveLength(1);
});

test("explicit separate-suite exclusion cannot accidentally run the full suite", () => {
  const root = fixture();
  put(root, "plugin/skills/drive-pr/new.ts");
  const run = gateRun(false, undefined, root, {
    JIG_GATES_SKIP_SEPARATE_SUITES: "1",
  });
  expect(testNames(run)).toEqual([]);
  expect(names(run)).toContain("bun run quality");
});

test("an invalid catalog cannot narrow a run", () => {
  const root = fixture();
  put(root, CATALOG, "areas: {}");
  full(gateRun(false, undefined, root, {}));
});

test("the full override takes precedence over a dispatcher launch", () => {
  const root = fixture();
  put(root, ".config/jig.yaml", "gates:\n  dispatch_fast: true\n");
  const env = {
    JIG_LAUNCH: "20260101T000000Z-abcdef12",
    JIG_HOME: process.env.JIG_HOME,
  };
  expect(gateRun(false, undefined, root, env).dispatch).toBe(true);
  full(gateRun(false, undefined, root, env, true));
});
