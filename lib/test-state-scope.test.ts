/**
 * Test state scoping and the real-state guard: a test process and every child
 * it starts keep their request budget inside the per-process temp scope unless
 * the test names its own, and a write into the real state directory fails the
 * run naming the path.
 */
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  defaultLedgerPath,
  ledgerReport,
  recordCall,
} from "../plugin/shared/outbound/ledger.ts";
import {
  formatRealStateDirs,
  guardLogReader,
  guardRealStatePath,
  homeOf,
  machineStateDir,
} from "../plugin/shared/jig-home.ts";
import { hostIdFile } from "../plugin/shared/liveness.ts";
import { defaultRunTabDeps } from "../packages/harness/src/shared/orca-tabs.ts";
import { detectionCacheDir } from "../packages/harness/src/shared/tracker/facets/detect.ts";
import {
  expectSpawnExit,
  expectSpawnExited,
  expectSpawnExitNot,
} from "./test-helpers/expect-spawn-exit.ts";
import { scopeTestTmpdir } from "./test-tmpdir.ts";

const PRELOAD_PATH = join(import.meta.dir, "test-tmpdir-bun-preload.ts");
const LEDGER = join(import.meta.dir, "../plugin/shared/outbound/ledger.ts");
const BUDGET = join(import.meta.dir, "../plugin/shared/outbound/budget.ts");
const ORCA_GUARD = join(
  import.meta.dir,
  "../packages/harness/src/shared/orca-guard.ts",
);
const GC_LOCK = join(
  import.meta.dir,
  "../packages/harness/src/shared/gc-lock.ts",
);
const LIVENESS = join(import.meta.dir, "../plugin/shared/liveness.ts");

/** The scoped variables a test removes to stand for a run that set none. */
const UNSCOPED = {
  JIG_STATE_DIR: "",
  JIG_STATE_DIR_HOME: "",
  JIG_DEFAULT_LEDGER_PATH: "",
  JIG_DEFAULT_LEDGER_PATH_HOME: "",
};

function withEnv<T>(
  vars: Record<string, string | undefined>,
  body: () => T,
): T {
  const before = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return body();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const outerScope = scopeTestTmpdir();
afterAll(() => outerScope.release());

function probe(
  source: string,
  files: Record<string, string> = {},
  extraEnv: Record<string, string | undefined> = {},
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
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: systemTmp,
    TMP: systemTmp,
    TEMP: systemTmp,
    ...extraEnv,
  };
  for (const [name, value] of Object.entries(env))
    if (value === undefined) delete env[name];
  const result = Bun.spawnSync([process.execPath, "test", "probe.test.ts"], {
    cwd: fixture,
    env,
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

test("the Orca guard, the gc locks and the host id stay under the home when JIG_STATE_DIR names another directory", () => {
  const dir = mkdtempSync(join(outerScope.root, "shared-roots."));
  const home = join(dir, "home");
  const moved = join(dir, "moved");
  mkdirSync(home);
  const script = join(dir, "roots.ts");
  writeFileSync(
    script,
    `import { guardRoot } from ${JSON.stringify(ORCA_GUARD)};
import { exclusiveGcLock, sharedFixtureGcLock } from ${JSON.stringify(GC_LOCK)};
import { hostIdFile } from ${JSON.stringify(LIVENESS)};
const release = sharedFixtureGcLock();
let exclusiveRan = false;
try {
  await exclusiveGcLock("scratch", async () => { exclusiveRan = true; });
} catch {}
release();
console.log(JSON.stringify({ guard: guardRoot(), host: hostIdFile(), exclusiveRan }));
`,
  );
  const run = Bun.spawnSync([process.execPath, script], {
    env: {
      ...process.env,
      ...UNSCOPED,
      HOME: home,
      USERPROFILE: home,
      JIG_STATE_DIR: moved,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(run, 0, "shared roots");
  const state = join(home, ".local", "state", "jig");
  expect(
    JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? ""),
  ).toEqual({
    guard: join(state, "orca-guard"),
    host: join(state, "host-id"),
    exclusiveRan: false,
  });
});

test("Windows homes come from USERPROFILE before HOME, as the Orca guard contract reads them", () => {
  const env = { HOME: "/c/Users/someone", USERPROFILE: "C:\\Users\\someone" };
  expect(homeOf(env, "win32")).toBe("C:\\Users\\someone");
  expect(homeOf(env, "linux")).toBe("/c/Users/someone");
});

test("a test run launched with its own state directory and ledger keeps them, and so do its children", () => {
  const chosen = mkdtempSync(join(outerScope.root, "chosen."));
  const stateDir = join(chosen, "state");
  const ledger = join(chosen, "ledger.sqlite");
  const run = probe(
    `
import { test, expect } from "bun:test";
test("kept", () => {
  expect(process.env.JIG_STATE_DIR).toBe(${JSON.stringify(stateDir)});
  expect(process.env.JIG_DEFAULT_LEDGER_PATH).toBe(${JSON.stringify(ledger)});
  const child = Bun.spawnSync(
    [process.execPath, "-e", "console.log(process.env.JIG_STATE_DIR + '|' + process.env.JIG_DEFAULT_LEDGER_PATH)"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(child.stdout.toString().trim()).toBe(${JSON.stringify(`${stateDir}|${ledger}`)});
});
`,
    {},
    {
      JIG_STATE_DIR: stateDir,
      JIG_STATE_DIR_HOME: undefined,
      JIG_DEFAULT_LEDGER_PATH: ledger,
      JIG_DEFAULT_LEDGER_PATH_HOME: undefined,
    },
  );
  expectSpawnExit(run, 0, `explicit state kept\n${run.stdout}\n${run.stderr}`);
});

test("a test that gives this process another home gets that home's budget, not the shared test ledger", () => {
  const home = mkdtempSync(join(outerScope.root, "other-home."));
  withEnv({ HOME: home, USERPROFILE: home }, () => {
    expect(defaultLedgerPath()).toBe(
      join(home, ".local", "state", "jig", "tracker", "budget.sqlite"),
    );
  });
});

test.skipIf(process.platform === "win32")(
  "the guard follows symbolic links into the real state directory",
  () => {
    const dir = mkdtempSync(join(outerScope.root, "guard-link."));
    const real = join(dir, "real");
    mkdirSync(join(real, "tracker"), { recursive: true });
    symlinkSync(real, join(dir, "dir-link"));
    symlinkSync(join(real, "tracker", "new.sqlite"), join(dir, "file-link"));
    const log = join(dir, "guard.log");
    const env = { JIG_TEST_STATE_GUARD: log, JIG_TEST_STATE_REAL_DIR: real };
    expect(() =>
      guardRealStatePath(
        join(dir, "dir-link", "tracker", "budget.sqlite"),
        env,
      ),
    ).toThrow("real state directory");
    expect(() => guardRealStatePath(join(dir, "file-link"), env)).toThrow(
      "real state directory",
    );
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  },
);

test("the guard watches a real state directory whose name holds the path delimiter", () => {
  const dir = mkdtempSync(join(outerScope.root, "guard-delimiter."));
  const real = join(dir, `home${delimiter}dev`, ".local", "state", "jig");
  const other = join(dir, "nested", ".local", "state", "jig");
  const env = {
    JIG_TEST_STATE_GUARD: join(dir, "guard.log"),
    JIG_TEST_STATE_REAL_DIR: formatRealStateDirs([other, real]),
  };
  expect(() =>
    guardRealStatePath(join(real, "tracker", "budget.sqlite"), env),
  ).toThrow("real state directory");
  expect(() =>
    guardRealStatePath(join(dir, "home", "budget.sqlite"), env),
  ).not.toThrow();
});

test("a real state value naming no directory leaves the guard watching this home's", () => {
  const dir = mkdtempSync(join(outerScope.root, "guard-malformed."));
  const home = join(dir, "home");
  const other = join(dir, "other", ".local", "state", "jig");
  const store = join(machineStateDir(home), "tracker", "budget.sqlite");
  for (const value of ["[]", '[""]', JSON.stringify([other, 1])]) {
    const env = {
      HOME: home,
      USERPROFILE: home,
      JIG_TEST_STATE_GUARD: join(dir, "guard.log"),
      JIG_TEST_STATE_REAL_DIR: value,
    };
    expect(() => guardRealStatePath(store, env)).toThrow(
      "real state directory",
    );
  }
});

test("the fixture exemption under one watched directory does not exempt a store another forbids", () => {
  const dir = mkdtempSync(join(outerScope.root, "guard-exempt."));
  const parent = join(dir, "real");
  const nested = join(parent, "nested-home", ".local", "state", "jig");
  const env = {
    JIG_TEST_STATE_GUARD: join(dir, "guard.log"),
    JIG_TEST_STATE_REAL_DIR: formatRealStateDirs([nested, parent]),
  };
  expect(() =>
    guardRealStatePath(join(nested, "test-fixtures-extra", "db"), env),
  ).toThrow("real state directory");
  expect(() =>
    guardRealStatePath(join(parent, "test-fixtures-extra", "db"), env),
  ).not.toThrow();
});

test("an explicit Orca tabs or facet cache directory inside the real state directory is guarded", () => {
  const dir = mkdtempSync(join(outerScope.root, "guard-override."));
  const real = join(dir, "real");
  const env = {
    JIG_TEST_STATE_GUARD: join(dir, "guard.log"),
    JIG_TEST_STATE_REAL_DIR: real,
    JIG_ORCA_TABS_DIR: join(real, "orca-tabs"),
    JIG_FACET_CACHE_DIR: join(real, "facet-detection"),
  };
  expect(() => defaultRunTabDeps(env)).toThrow("real state directory");
  expect(() => detectionCacheDir(env)).toThrow("real state directory");
});

test("the guard log reader loses no line a child appends while it reads", async () => {
  const dir = mkdtempSync(join(outerScope.root, "guard-log."));
  const log = join(dir, "guard.log");
  const writer = join(dir, "writer.ts");
  const lines = 3000;
  writeFileSync(
    writer,
    `import { appendFileSync } from "node:fs";
for (let i = 0; i < ${lines}; i++) appendFileSync(${JSON.stringify(log)}, "line-" + i + "\\n");
`,
  );
  const take = guardLogReader(log);
  const child = Bun.spawn([process.execPath, writer], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const seen: string[] = [];
  while (child.exitCode === null) {
    seen.push(...take());
    await Bun.sleep(0);
  }
  await expectSpawnExited(child, 0, "guard log writer");
  seen.push(...take());
  expect(new Set(seen).size).toBe(lines);
});

test("a child whose guard log cannot record a violation still fails, though the store it opened swallows errors", () => {
  const dir = mkdtempSync(join(outerScope.root, "guard-unrecorded."));
  const home = join(dir, "home");
  mkdirSync(home);
  const budget = join(
    home,
    ".local",
    "state",
    "jig",
    "tracker",
    "budget.sqlite",
  );
  const child = join(dir, "child.ts");
  writeFileSync(
    child,
    `import { sqliteBudgetStore } from ${JSON.stringify(BUDGET)};
sqliteBudgetStore(${JSON.stringify(budget)}).read("key");
`,
  );
  const run = Bun.spawnSync([process.execPath, child], {
    env: {
      ...process.env,
      ...UNSCOPED,
      HOME: home,
      USERPROFILE: home,
      JIG_TEST_STATE_GUARD: join(dir, "missing", "guard.log"),
      JIG_TEST_STATE_REAL_DIR: join(home, ".local", "state", "jig"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExitNot(run, 0, "unrecorded guard violation");
  expect(run.stderr.toString()).toContain(budget);
});

test("this test process, scoped by the preload, reads the machine's host id file under its home", () => {
  expect(process.env.JIG_STATE_DIR).toContain("jig-test-tmp.");
  expect(hostIdFile()).toBe(
    join(homedir(), ".local", "state", "jig", "host-id"),
  );
});

test("a nested test run's write into the real state directory fails the run that started it, though it ignores the nested exit", () => {
  const run = probe(
    `
import { test } from "bun:test";
test("ignores the nested run's exit", () => {
  // Named explicitly: without the fixture tracker a child gets Bun's startup
  // environment, not the guard this run's preload set.
  Bun.spawnSync([process.execPath, "test", "inner.test.ts"], {
    cwd: import.meta.dir,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
});
`,
    {
      "inner.test.ts": `import { test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { sqliteBudgetStore } from ${JSON.stringify(BUDGET)};
test("inner writes real state", () => {
  try {
    sqliteBudgetStore(join(homedir(), ".local", "state", "jig", "tracker", "budget.sqlite")).read("key");
  } catch {}
});
`,
    },
  );
  expectSpawnExitNot(run, 0, "nested real state guard");
  expect(`${run.stdout}\n${run.stderr}`).toContain(
    join(run.home, ".local", "state", "jig", "tracker", "budget.sqlite"),
  );
});

test.skipIf(process.platform === "win32")(
  "the guard judges a parent segment after a link where the link points",
  () => {
    const dir = mkdtempSync(join(outerScope.root, "guard-dotdot."));
    const real = join(dir, "real");
    mkdirSync(join(real, "sub"), { recursive: true });
    symlinkSync(join(real, "sub"), join(dir, "link"));
    const env = {
      JIG_TEST_STATE_GUARD: join(dir, "guard.log"),
      JIG_TEST_STATE_REAL_DIR: real,
    };
    // Spelled by hand: join() would drop the `link/..` the filesystem follows.
    expect(() =>
      guardRealStatePath(`${dir}/link/../budget.sqlite`, env),
    ).toThrow("real state directory");
    expect(() =>
      guardRealStatePath(`${dir}/link/../../outside.sqlite`, env),
    ).not.toThrow();
  },
);

test("a nested test run given another home still fails the run that started it when it opens that run's real state", () => {
  const run = probe(
    `
import { test } from "bun:test";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
test("gives the nested run another home and ignores its exit", () => {
  const other = join(import.meta.dir, "other-home");
  mkdirSync(other, { recursive: true });
  Bun.spawnSync([process.execPath, "test", "inner.test.ts"], {
    cwd: import.meta.dir,
    env: {
      ...process.env,
      HOME: other,
      USERPROFILE: other,
      PARENT_BUDGET: join(homedir(), ".local", "state", "jig", "tracker", "budget.sqlite"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
});
`,
    {
      "inner.test.ts": `import { test } from "bun:test";
import { sqliteBudgetStore } from ${JSON.stringify(BUDGET)};
test("inner opens the parent's real state", () => {
  try {
    sqliteBudgetStore(process.env.PARENT_BUDGET).read("key");
  } catch {}
});
`,
    },
  );
  expectSpawnExitNot(run, 0, "nested run with another home");
  expect(`${run.stdout}\n${run.stderr}`).toContain(
    join(run.home, ".local", "state", "jig", "tracker", "budget.sqlite"),
  );
});

test.skipIf(process.platform === "win32")(
  "a nested test run's write through a link and a parent segment still fails the run that started it",
  () => {
    const run = probe(
      `
import { test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
test("links into its real state and ignores the nested exit", () => {
  const sub = join(homedir(), ".local", "state", "jig", "sub");
  mkdirSync(sub, { recursive: true });
  symlinkSync(sub, join(import.meta.dir, "link"));
  Bun.spawnSync([process.execPath, "test", "inner.test.ts"], {
    cwd: import.meta.dir,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
});
`,
      {
        "inner.test.ts": `import { test } from "bun:test";
import { sqliteBudgetStore } from ${JSON.stringify(BUDGET)};
test("inner writes through link/..", () => {
  try {
    sqliteBudgetStore(import.meta.dir + "/link/../linked.sqlite").read("key");
  } catch {}
});
`,
      },
    );
    expectSpawnExitNot(run, 0, "nested link/.. write");
    expect(`${run.stdout}\n${run.stderr}`).toContain("link/../linked.sqlite");
  },
);
