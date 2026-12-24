// Bun `[test] preload` adapter for the temp-dir scope. `bun test` runs as a
// single process (no per-file worker pool), so this fires exactly once, before
// any test executes. See test-tmpdir.ts for what the scope does and why. A
// consumer that needs different names writes its own three-line adapter
// passing options to `scopeTestTmpdir`.
//
// Order it AFTER any preload that can refuse the run outright with
// `process.exit`: a refused run should not have created a directory to clean
// up.
//
// Teardown is a preload-scope `afterAll`, NOT `process.on("exit")`: an `exit`
// handler registered from a preload does not run at all when the runner is
// `bun test` (it does under plain `bun`), so the obvious spelling cleans up
// nothing and looks like it works. A preload-scope `afterAll` runs once after
// the last test file, including when tests failed.
//
// `bun test --watch` reuses one process across file-change cycles, but Bun
// re-evaluates this entire preload module, top-level code included, on every
// cycle, so a fresh root is created before each cycle's tests run.
// test-tmpdir-bun-preload.test.ts pins that behavior.
//
// Deliberate residual: no teardown hook runs when the process is killed by a
// signal, so a suite torn down by a CI timeout or a deadman leaves its root
// behind. That is one prefixed directory tree per killed run, which an
// registered collector can remove only after its durable fixture membership
// proves every child gone. A native launch or missing acknowledgement keeps
// the scope unverified. Installing SIGINT/SIGTERM handlers here
// would change Ctrl-C semantics for every test process to reclaim that
// remainder, which is not a trade worth making.
//
// Bun caches the transpiled output of large source files under the home
// directory. Many fixtures start a child with a fake home inside the scope,
// and each such child rebuilt that cache there: hundreds of files per start,
// most of the dispatch suite's scratch, on a shared /tmp whose inode table
// runs out. Children that inherit this environment share one cache under the
// real home instead, set before the scope so a run that already chose a cache
// keeps it.
//
// The adapter also scopes Jig's machine state under the root: `JIG_STATE_DIR`
// and the default ledger path point inside it, for this process and every
// child it starts (see state-dir.ts for the home witness that lets a test
// naming its own home keep that home's state). A guard records and fails the
// run, naming the path, when a test or a child opens a Jig store in the real
// state directory; the fixture registry the preload keeps there is exempt.
import { afterAll, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { swallow } from "../plugin/shared/errors.ts";
import {
  homeOf,
  JIG_DEFAULT_LEDGER_PATH_ENV,
  JIG_DEFAULT_LEDGER_PATH_HOME_ENV,
  JIG_STATE_DIR_ENV,
  JIG_STATE_DIR_HOME_ENV,
  JIG_TEST_STATE_GUARD_ENV,
  JIG_TEST_STATE_REAL_DIR_ENV,
  machineStateDir,
} from "../plugin/shared/state-dir.ts";
import { setChildEnv } from "./test-fixture-tracking.ts";
import { reapAbandonedTestTmpdirs, scopeTestTmpdir } from "./test-tmpdir.ts";

// Shared global names read by `plugin/shared/outbound/ledger.ts` and registered
// by `plugin/shared/records/db.ts` when loaded, so test startup does not import
// either module (or SQLite) into every test process. The harness key tells
// the records module that a test harness is active in this realm, so only such
// a copy registers its closer and a test run's registrations are retired at
// teardown.
type PreloadGlobals = typeof globalThis & {
  __jigDefaultLedgerPath?: string;
  __jigDatabaseHarness?: boolean;
  __jigDatabaseClosers?: Set<(path: string) => void>;
};

process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??= join(
  homeOf(process.env),
  ".bun",
  "install",
  "cache",
  "@t@",
);
const realHome = homeOf(process.env);
const realStateDir = machineStateDir(realHome);
let ledgerPath = "";
let guardLog = "";
const previousEnv = new Map<string, string | undefined>();
const assignedEnv = new Map<string, string>();

function setScopedEnv(name: string, value: string): void {
  if (!previousEnv.has(name)) previousEnv.set(name, process.env[name]);
  process.env[name] = value;
  assignedEnv.set(name, value);
}

function restoreEnv(): void {
  for (const [name, value] of previousEnv) {
    if (process.env[name] !== assignedEnv.get(name)) continue;
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  previousEnv.clear();
  assignedEnv.clear();
}

function guardError(paths: string[]): Error {
  return new Error(
    `test state guard: a test or its child opened a Jig store in the real state directory:\n${paths
      .map((path) => `  ${path}`)
      .join("\n")}`,
  );
}

function takeGuardViolations(): string[] {
  if (guardLog === "" || !existsSync(guardLog)) return [];
  let text = "";
  try {
    text = readFileSync(guardLog, "utf8");
  } catch (error) {
    swallow(error, "the test state guard log is unreadable");
    return [];
  }
  try {
    rmSync(guardLog, { force: true });
  } catch (error) {
    // The read already found the violations; removal is best effort.
    swallow(error, "the test state guard log is left behind");
  }
  return [
    ...new Set(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}

const scope = scopeTestTmpdir({
  fixtureStartup: true,
  prepareRoot(root: string): void {
    ledgerPath = join(root, "outbound-budget.sqlite");
    const stateDir = join(root, "state");
    guardLog = join(root, "state-guard.log");
    // A fallback host identity is machine-wide: the fixture registry judges
    // processes across runs by it, so the scoped state carries the real
    // host-id when one exists, else an id derived from this host's name that
    // every test process on it derives alike.
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const target = join(stateDir, "host-id");
      try {
        copyFileSync(join(realStateDir, "host-id"), target);
      } catch {
        const derived = createHash("sha256")
          .update(`jig test host id\0${hostname()}`)
          .digest("hex")
          .slice(0, 32);
        writeFileSync(target, `${derived}\n`, { flag: "wx", mode: 0o600 });
      }
    } catch {
      // The scoped host-id could not be written; a process then derives or
      // creates its own.
    }
    setScopedEnv(JIG_STATE_DIR_ENV, stateDir);
    setScopedEnv(JIG_STATE_DIR_HOME_ENV, realHome);
    setScopedEnv(JIG_DEFAULT_LEDGER_PATH_ENV, ledgerPath);
    setScopedEnv(JIG_DEFAULT_LEDGER_PATH_HOME_ENV, realHome);
    setScopedEnv(JIG_TEST_STATE_GUARD_ENV, guardLog);
    setScopedEnv(JIG_TEST_STATE_REAL_DIR_ENV, realStateDir);
    setChildEnv({
      [JIG_STATE_DIR_ENV]: stateDir,
      [JIG_STATE_DIR_HOME_ENV]: realHome,
      [JIG_DEFAULT_LEDGER_PATH_ENV]: ledgerPath,
      [JIG_DEFAULT_LEDGER_PATH_HOME_ENV]: realHome,
      [JIG_TEST_STATE_GUARD_ENV]: guardLog,
      [JIG_TEST_STATE_REAL_DIR_ENV]: realStateDir,
    });
  },
});
await reapAbandonedTestTmpdirs(scope);
// Fake transport calls still exercise SQLite, within this test cycle's scope.
const globals = globalThis as PreloadGlobals;
globals.__jigDatabaseHarness = true;
globals.__jigDefaultLedgerPath = ledgerPath;

afterEach(() => {
  const violations = takeGuardViolations();
  if (violations.length > 0) throw guardError(violations);
});

afterAll(() => {
  // Every registered closer is attempted and the scope is released even when
  // one throws: a failed close is reported after the cleanup runs.
  const violations = takeGuardViolations();
  let failure: unknown;
  const closers = globals.__jigDatabaseClosers;
  try {
    for (const close of closers ?? []) {
      try {
        close(ledgerPath);
      } catch (error) {
        failure ??= error;
      }
    }
  } finally {
    closers?.clear();
    if (globals.__jigDefaultLedgerPath === ledgerPath)
      delete globals.__jigDefaultLedgerPath;
    if (globals.__jigDatabaseHarness === true)
      delete globals.__jigDatabaseHarness;
    scope.release();
    restoreEnv();
  }
  if (violations.length > 0) throw guardError(violations);
  if (failure !== undefined) throw failure;
});
