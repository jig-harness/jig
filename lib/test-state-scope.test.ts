/**
 * Test state scoping and the real-state guard: a test process and every child
 * it starts keep their request budget inside the per-process temp scope unless
 * the test names its own, and a write into the real state directory fails the
 * run naming the path.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  defaultLedgerPath,
  ledgerReport,
  recordCall,
} from "../plugin/shared/outbound/ledger.ts";
import { guardRealStatePath } from "../plugin/shared/state-dir.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "./test-helpers/expect-spawn-exit.ts";
import { scopeTestTmpdir } from "./test-tmpdir.ts";

const PRELOAD_PATH = join(import.meta.dir, "test-tmpdir-bun-preload.ts");
const LEDGER = join(import.meta.dir, "../plugin/shared/outbound/ledger.ts");
const BUDGET = join(import.meta.dir, "../plugin/shared/outbound/budget.ts");

const outerScope = scopeTestTmpdir();
afterAll(() => outerScope.release());

function probe(
  source: string,
  files: Record<string, string> = {},
): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  home: string;
} {
  const fixture = mkdtempSync(join(outerScope.root, "state-scope."));
  const home = join(fixture, "home");
  const systemTmp = join(fixture, "tmp");
  mkdirSync(home);
  mkdirSync(systemTmp);
  writeFileSync(
    join(fixture, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(PRELOAD_PATH)}]\n`,
  );
  writeFileSync(join(fixture, "probe.test.ts"), source);
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(fixture, name), text);
  const result = Bun.spawnSync([process.execPath, "test", "probe.test.ts"], {
    cwd: fixture,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: systemTmp,
      TMP: systemTmp,
      TEMP: systemTmp,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    home,
  };
}

test("a test and the child it starts share a request budget under the test scope", () => {
  const dir = mkdtempSync(join(outerScope.root, "scope-child."));
  const childPath = join(dir, "child.ts");
  writeFileSync(
    childPath,
    `import { recordCall } from ${JSON.stringify(LEDGER)};
recordCall({ system: "github", credential: "test-key", operation: "ScopeChild", cost: 1, durationMs: 1 });
`,
  );
  recordCall({
    system: "github",
    credential: "test-key",
    operation: "ScopeParent",
    cost: 1,
    durationMs: 1,
  });
  const child = Bun.spawnSync([process.execPath, childPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(child, 0, "child budget");
  const operations = new Set(ledgerReport().rows.map((row) => row.operation));
  expect(operations.has("ScopeParent")).toBe(true);
  expect(operations.has("ScopeChild")).toBe(true);
  expect(defaultLedgerPath()).toContain("jig-test-tmp.");
  expect(defaultLedgerPath().startsWith(join(homedir(), ".local"))).toBe(false);
});

test("the guard fails an in-process write into the real state directory, naming the path", () => {
  const run = probe(`
import { test, expect } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { sqliteBudgetStore } from ${JSON.stringify(BUDGET)};
test("real state", () => {
  const path = join(homedir(), ".local", "state", "jig", "tracker", "budget.sqlite");
  expect(sqliteBudgetStore(path).read("key")).toBeNull();
});
`);
  expectSpawnExitNot(run, 0, "real state guard");
  const output = `${run.stdout}\n${run.stderr}`;
  expect(output).toContain("real state directory");
  expect(output).toContain(
    join(run.home, ".local", "state", "jig", "tracker", "budget.sqlite"),
  );
});

test("the guard fails a child's write into the real state directory, naming the path", () => {
  const run = probe(
    `
import { test } from "bun:test";
import { join } from "node:path";
test("child writes real state", () => {
  Bun.spawnSync([process.execPath, join(import.meta.dir, "child.ts")], {
    env: {
      ...process.env,
      JIG_STATE_DIR: "",
      JIG_STATE_DIR_HOME: "",
      JIG_DEFAULT_LEDGER_PATH: "",
      JIG_DEFAULT_LEDGER_PATH_HOME: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
});
`,
    {
      "child.ts": `import { sqliteBudgetStore } from ${JSON.stringify(BUDGET)};
sqliteBudgetStore().read("key");
`,
    },
  );
  expectSpawnExitNot(run, 0, "real state guard");
  const output = `${run.stdout}\n${run.stderr}`;
  expect(output).toContain("real state directory");
  expect(output).toContain(
    join(run.home, ".local", "state", "jig", "tracker", "budget.sqlite"),
  );
});

test("the fixture registry path in real state is exempt from the guard", () => {
  expect(() =>
    guardRealStatePath(
      join(homedir(), ".local", "state", "jig", "test-fixtures-v1", "scope"),
    ),
  ).not.toThrow();
});
