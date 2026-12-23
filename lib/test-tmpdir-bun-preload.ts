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
import { afterAll } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { scopeTestTmpdir } from "./test-tmpdir.ts";
import { reapAbandonedTestTmpdirs } from "./test-tmpdir-reap.ts";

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
  homedir(),
  ".bun",
  "install",
  "cache",
  "@t@",
);
// Remove abandoned scopes an earlier killed run left before creating this
// run's own scope, under the scratch admission the fixture store shares.
await reapAbandonedTestTmpdirs(tmpdir());
const scope = scopeTestTmpdir({ fixtureStartup: true });
// Fake transport calls still exercise SQLite, within this test cycle's scope.
const ledgerPath = join(scope.root, "outbound-budget.sqlite");
const globals = globalThis as PreloadGlobals;
globals.__jigDatabaseHarness = true;
globals.__jigDefaultLedgerPath = ledgerPath;
afterAll(() => {
  // Every registered closer is attempted and the scope is released even when
  // one throws: a failed close is reported after the cleanup runs.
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
  }
  if (failure !== undefined) throw failure;
});
