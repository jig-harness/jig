// Per-test-process temp-dir scope: gives every test process its own subtree of
// the system temp dir and removes it when the process exits, so scratch
// directories a suite never cleans up are removed after normal teardown.
//
// The failure this exists to stop: a shared build host's `/tmp` was a tmpfs
// with a fixed inode table that reached 100% while the disk still reported
// free space, so every gate on the host failed with `ENOSPC ... mkdtemp` for
// every worktree, regardless of the diff. A dependency's own test helper
// mkdtemps a directory per synth and never removes it; one full suite run
// leaked over a thousand empty directories, per worktree, per run. Such call
// sites cannot be fixed one by one (some sit inside a dependency), so the
// scope is applied one level up, where `os.tmpdir()` is resolved.
//
// Wire it in through the runner's "run something once before tests start" hook
// (Bun `[test] preload`; see test-tmpdir-bun-preload.ts) so it applies however
// the run was invoked, without editing any call site. Bun resolves
// bunfig.toml from the working directory only, with no walk-up, so a test run
// whose cwd is a subdirectory without its own bunfig.toml gets no scope.
//
// Published for tests that need to assert containment (the system temp dir did
// not grow) without importing this module across a package boundary:
//   JIG_TEST_TMPDIR         this process's scoped root
//   JIG_TEST_TMPDIR_SYSTEM  the temp dir it would otherwise have used
// A consumer that needs different names (for example so a host-side sweep can
// reap by its own prefix) passes them in the options.
import {
  type Dirent,
  lstatSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  exclusiveGcLock,
  sharedFixtureGcLock,
} from "../packages/harness/src/shared/gc-lock.ts";
import {
  readScratchOwner,
  SCRATCH_OWNER_FILE,
  writeScratchOwner,
} from "../packages/harness/src/shared/scratch-owner.ts";
import {
  fixtureScopeInventory,
  proveFixtureScope,
  retireFixtureScope,
  testFixtureRegistryRoot,
  type FixtureScope,
  withinFixtureRoot,
} from "../packages/harness/src/shared/test-fixture-registry.ts";
import { errnoCode, swallow } from "../plugin/shared/errors.ts";
import { isAliveSync, ownIdentity } from "../plugin/shared/liveness.ts";
import { log } from "../plugin/shared/log.ts";
import { processTable } from "../plugin/shared/process-table.ts";
import { currentMs } from "../plugin/shared/time.ts";
import { trackFixtureScope } from "./test-fixture-tracking.ts";

/**
 * A scope without durable fixture membership remains report-only, so a home
 * the admission store cannot be created in (a read-only container or sandbox
 * home) costs no safety. Its owner record alone never permits collection. Every
 * other admission failure, a collection in progress above all, still refuses.
 */
function scratchAdmission(): () => void {
  try {
    return sharedFixtureGcLock();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EROFS" || code === "EACCES" || code === "EPERM")
      return () => undefined;
    throw error;
  }
}

export const TEST_TMPDIR_PREFIX = "jig-test-tmp.";
export const TEST_TMPDIR_ENV = "JIG_TEST_TMPDIR";
export const TEST_TMPDIR_SYSTEM_ENV = "JIG_TEST_TMPDIR_SYSTEM";

/**
 * Every variable `os.tmpdir()` consults. The precedence differs by platform:
 * POSIX reads TMPDIR, TMP, TEMP in that order; Windows reads TEMP and TMP and
 * never TMPDIR. All three have to move together or the scope silently fails
 * to apply on one of them.
 */
const TMPDIR_VARS = ["TMPDIR", "TMP", "TEMP"] as const;

export interface TestTmpdirOptions {
  /** Caller-owned first preload, before any fixture, environment change or earlier hook. */
  fixtureStartup?: boolean;
  /** Directory-name prefix of the scoped root; a host sweep can reap by it. */
  prefix?: string;
  /** Env var publishing the scoped root. */
  rootEnv?: string;
  /** Env var publishing the temp dir the scope replaced. */
  systemEnv?: string;
}

export interface TestTmpdirScope {
  /** The scoped root. `os.tmpdir()` resolves here until `release()`. */
  root: string;
  /** What `os.tmpdir()` resolved to before the scope was applied. */
  systemTmpdir: string;
  /**
   * Restores the previous environment and removes `root` and everything under
   * it. Idempotent: safe to call from both an exit handler and a test's own
   * teardown.
   */
  release(): void;
}

/**
 * Fails before anything is created. The prefix must stay a single path
 * component, or `join` could place the root outside the current temp dir where
 * a parent scope's recursive cleanup cannot reach it. The published names must
 * be distinct from each other and from the vars `os.tmpdir()` reads, or one
 * assignment silently overwrites another. Names compare case-insensitively on
 * every platform because Windows environments are case-insensitive.
 */
function validateOptions(
  prefix: string,
  rootEnv: string,
  systemEnv: string,
): void {
  // `join` normalizes "" and "." away and ".." up a level, so `mkdtemp` would
  // create a sibling of (or a directory above) the current temp dir.
  if (
    /[\\/]/.test(prefix) ||
    prefix.includes("\0") ||
    prefix === "" ||
    prefix === "." ||
    prefix === ".."
  )
    throw new Error(
      `scopeTestTmpdir: prefix ${JSON.stringify(prefix)} must be a non-empty directory-name prefix without path separators or dot components`,
    );
  const taken = new Set<string>(TMPDIR_VARS);
  for (const name of [rootEnv, systemEnv]) {
    const key = name.toUpperCase();
    if (taken.has(key))
      throw new Error(
        `scopeTestTmpdir: env name ${JSON.stringify(name)} collides with TMPDIR/TMP/TEMP or another published name`,
      );
    taken.add(key);
  }
}

/** Log cleanup faults without replacing a failure that triggered cleanup. */
function removeScratchTree(root: string): boolean {
  try {
    rmSync(root, { recursive: true, force: true });
    return true;
  } catch (cleanup) {
    process.stderr.write(
      `test-tmpdir: could not remove ${root}: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}\n`,
    );
    return false;
  }
}

/**
 * Redirects `os.tmpdir()` for this process to a fresh directory under the
 * current one.
 *
 * Nesting is deliberately not special-cased: a test process that spawns
 * another one gets a root inside its parent's root, and both clean up their
 * own. The parent's recursive removal covers a child that died without
 * running its handler.
 *
 * Same-process nesting (two scopes live in one process) is expected to release
 * in LIFO order. `release()` guards the shared-environment restore against a
 * non-LIFO or retried-out-of-order call, but an outer scope's recursive
 * removal still deletes whatever is under its root, including a still-live
 * inner scope's directory, if released first.
 */
export function scopeTestTmpdir(
  options: TestTmpdirOptions = {},
): TestTmpdirScope {
  const prefix = options.prefix ?? TEST_TMPDIR_PREFIX;
  const rootEnv = options.rootEnv ?? TEST_TMPDIR_ENV;
  const systemEnv = options.systemEnv ?? TEST_TMPDIR_SYSTEM_ENV;
  validateOptions(prefix, rootEnv, systemEnv);
  const systemTmpdir = tmpdir();
  const releaseAdmission = scratchAdmission();
  let root: string;
  try {
    root = mkdtempSync(join(systemTmpdir, prefix));
    try {
      writeScratchOwner(root);
    } catch (error) {
      removeScratchTree(root);
      throw error;
    }
  } finally {
    releaseAdmission();
  }

  // The live owner protects this root while top-level registration waits for
  // the index and exclusive scratch admission without holding a reader.
  try {
    trackFixtureScope(root, options.fixtureStartup);
  } catch (error) {
    removeScratchTree(root);
    throw error;
  }
  const previous = new Map<string, string | undefined>();
  for (const name of [...TMPDIR_VARS, rootEnv, systemEnv]) {
    previous.set(name, process.env[name]);
  }

  // What this scope itself assigned to each var. `release()` restores a var
  // only while it still holds the value recorded here, so a per-var check (not
  // a single combined `tmpdir()` read) lets a caller that reassigns just ONE
  // tracked var still get the other, still-owned vars restored correctly.
  const assigned = new Map<string, string>();
  for (const name of TMPDIR_VARS) assigned.set(name, root);
  assigned.set(rootEnv, root);
  assigned.set(systemEnv, systemTmpdir);

  for (const [name, value] of assigned) process.env[name] = value;

  // This only redirects `os.tmpdir()` for THIS process: in-process call sites
  // pick it up because they read `process.env` live. A CHILD spawned with no
  // explicit `env` does not. Bun snapshots a spawned child's inherited
  // environment at its own process's startup, not from a live `process.env`
  // read at spawn time, and this scope is applied after startup. Such a child
  // still inherits the ORIGINAL system tmpdir and any scratch it leaves behind
  // is not contained. A spawn that needs containment must forward `env`
  // explicitly.
  let removed = false;
  // Tracked apart from `removed`: a retry after a failed removal must not
  // restore the environment a second time, because by then a newer scope may
  // have published the very same values, which value equality cannot tell
  // apart from this scope's own.
  let restored = false;
  return {
    root,
    systemTmpdir,
    release() {
      if (removed) return;
      // A release that lost the removal race gets retried on a later call, by
      // which time a newer scope may have reassigned some or all of these
      // vars; restoring again would stomp that scope's live values with this
      // one's stale snapshot. So the restore happens on the first call only.
      if (!restored) {
        restored = true;
        for (const [name, value] of previous) {
          if (process.env[name] !== assigned.get(name)) continue;
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      removed = removeScratchTree(root);
    },
  };
}

// Leave headroom within a concurrent creator's six-second admission retry.
// All inventory and membership proofs share this deadline.
const STARTUP_SWEEP_MS = 3000;

function ownerGone(root: string, deadline: number): boolean {
  try {
    const owner = readScratchOwner(root);
    if (owner.start === null) return false;
    const verdict = isAliveSync(
      { ...ownIdentity(), pid: owner.pid, start: owner.start },
      undefined,
      performance.now() + deadline - currentMs(),
    );
    return verdict.ok && verdict.value.state === "dead";
  } catch (error) {
    swallow(error, "an unreadable test scratch owner keeps its scope");
    return false;
  }
}

function abandonedRoots(systemTmpdir: string): string[] {
  const deadline = currentMs() + STARTUP_SWEEP_MS;
  const roots: string[] = [];
  for (const entry of readdirSync(systemTmpdir, { withFileTypes: true })) {
    if (currentMs() >= deadline) break;
    if (!entry.name.startsWith(TEST_TMPDIR_PREFIX) || !entry.isDirectory())
      continue;
    const root = join(systemTmpdir, entry.name);
    if (ownerGone(root, deadline)) roots.push(root);
  }
  return roots;
}

/**
 * Every scratch owner record under `root`, a nested scope's included, must
 * prove dead: recursive removal deletes a nested scope's directory too, so a
 * live or unverifiable owner anywhere in the tree keeps the whole tree, and so
 * does a root whose own record is missing. The walk does not follow links, and
 * running out of time is no proof.
 */
function ownersGone(root: string, deadline: number): boolean {
  const walk = { directories: [root], rootOwner: false };
  for (const directory of walk.directories) {
    if (currentMs() >= deadline) return false;
    const entries = scopeEntries(directory);
    if (entries === null) return false;
    for (const entry of entries)
      if (!visitScopeEntry(root, directory, entry, walk, deadline))
        return false;
  }
  return walk.rootOwner;
}

/** A directory's entries; `null` when it cannot be read, which keeps the tree. */
function scopeEntries(directory: string): Dirent[] | null {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    // A directory removed during the walk holds nothing left to protect.
    if (errnoCode(error) === "ENOENT") return [];
    swallow(error, "an unreadable test scratch scope keeps its tree");
    return null;
  }
}

/** Queue a subdirectory or judge an owner record; false when that owner may live. */
function visitScopeEntry(
  root: string,
  directory: string,
  entry: Dirent,
  walk: { directories: string[]; rootOwner: boolean },
  deadline: number,
): boolean {
  if (entry.isDirectory()) walk.directories.push(join(directory, entry.name));
  else if (entry.name === SCRATCH_OWNER_FILE) {
    if (!ownerGone(directory, deadline)) return false;
    if (directory === root) walk.rootOwner = true;
  }
  return true;
}

async function fixturesGone(
  scopes: FixtureScope[],
  deadline: number,
  snapshot: typeof processTable,
): Promise<boolean> {
  for (const { root, registry } of scopes) {
    if (currentMs() >= deadline) return false;
    const proof = await proveFixtureScope(root, registry, deadline, snapshot);
    if (proof.state !== "dead") return false;
  }
  return currentMs() < deadline;
}

function retireDetachedScopes(
  scopes: FixtureScope[],
  retired: string[],
  deadline: number,
): void {
  for (const { root, registry } of scopes) {
    if (currentMs() >= deadline) break;
    const result = retireFixtureScope(root, registry, (path) =>
      retired.push(path),
    );
    if (!result.ok) log.warn(result.failure.reason, { root, registry });
  }
}

async function detachAbandonedRoot(
  root: string,
  scopes: FixtureScope[],
  staging: string,
  deadline: number,
  snapshot: typeof processTable,
): Promise<boolean> {
  try {
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
      return false;
    if (!ownersGone(root, deadline)) return false;
    if (!(await fixturesGone(scopes, deadline, snapshot))) return false;
    renameSync(root, join(staging, basename(root)));
    return true;
  } catch (error) {
    swallow(error, "an abandoned test scope could not be detached");
    return false;
  }
}

/**
 * A candidate's tree and every registration inside it are one unit: the
 * recursive removal deletes an independently registered nested scope too, so
 * its membership and its owner records are proved alongside the root's own.
 */
async function detachAbandonedRoots(
  candidates: string[],
  staging: string,
  retired: string[],
  registryRoot: string,
  deadline: number,
): Promise<string[]> {
  const inventory = fixtureScopeInventory(registryRoot, deadline);
  if (!inventory.ok) {
    log.debug("abandoned test scope sweep skipped: fixture inventory", {
      reason: inventory.failure.reason,
    });
    return [];
  }
  // Scratch admission prevents new fixture launches and registrations
  // throughout the batch, so one snapshot can judge its closed memberships.
  let rows: ReturnType<typeof processTable> | undefined;
  const snapshot = (timeout?: number) => (rows ??= processTable(timeout));
  const reaped: string[] = [];
  for (const root of candidates) {
    if (currentMs() >= deadline) break;
    const absolute = resolve(root);
    const enclosed = inventory.value.filter((scope) =>
      withinFixtureRoot(absolute, scope),
    );
    if (
      !enclosed.some((scope) => resolve(scope.root) === absolute) ||
      !(await detachAbandonedRoot(root, enclosed, staging, deadline, snapshot))
    )
      continue;
    reaped.push(root);
    retireDetachedScopes(enclosed, retired, deadline);
  }
  return reaped;
}

/**
 * Detach abandoned roots into the new run's private scope. Recursive cleanup
 * follows after scratch admission is released. If this run is killed during
 * cleanup, its own scope still contains the detached roots.
 */
export async function reapAbandonedTestTmpdirs(
  scope: Pick<TestTmpdirScope, "root" | "systemTmpdir">,
  registryRoot = testFixtureRegistryRoot(),
): Promise<string[]> {
  const retired: string[] = [];
  try {
    const candidates = abandonedRoots(scope.systemTmpdir);
    if (candidates.length === 0) return [];
    const staging = mkdtempSync(join(scope.root, "abandoned."));
    retired.push(staging);
    const deadline = currentMs() + STARTUP_SWEEP_MS;
    return await exclusiveGcLock(
      "scratch",
      () =>
        detachAbandonedRoots(
          candidates,
          staging,
          retired,
          registryRoot,
          deadline,
        ),
      join(dirname(registryRoot), "gc-locks"),
      { admissionDeadline: performance.now() + STARTUP_SWEEP_MS },
    );
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      swallow(error, "abandoned test scope sweep could not complete");
    return [];
  } finally {
    for (const path of retired) removeScratchTree(path);
  }
}
