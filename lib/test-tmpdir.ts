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
import { randomUUID } from "node:crypto";
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  exclusiveGcLock,
  gcAdmissionBusy,
  sharedFixtureGcLock,
} from "../packages/harness/src/shared/gc-lock.ts";
import {
  readScratchOwner,
  type ScratchOwner,
  SCRATCH_OWNER_FILE,
  scratchOwnerMatches,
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
import { isRecord } from "../plugin/shared/guards.ts";
import {
  decodeIdentity,
  encodeIdentity,
  isAliveSync,
  judge,
  ownIdentity,
  type ProcessIdentity,
} from "../plugin/shared/liveness.ts";
import { log } from "../plugin/shared/log.ts";
import {
  processTable,
  type ProcessRow,
} from "../plugin/shared/process-table.ts";
import { currentMs } from "../plugin/shared/time.ts";
import { trackFixtureScope } from "./test-fixture-tracking.ts";

/**
 * A scope without durable fixture membership remains report-only, so a home
 * the admission store cannot be created in (a read-only container or sandbox
 * home) costs no safety. Its owner record alone never permits collection. A
 * lock held past its wait costs none either while no scope encloses the new
 * one: nothing removes a directory without a registration. Inside another
 * scope, whose tree a sweep may be moving, it still refuses, as every other
 * admission failure does.
 */
function scratchAdmission(root: string): () => void {
  try {
    return sharedFixtureGcLock();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EROFS" || code === "EACCES" || code === "EPERM")
      return () => undefined;
    if (gcAdmissionBusy(error) && !insideScope(root)) return () => undefined;
    throw error;
  }
}

/** Whether a directory above `root` carries a scope's owner record; one that cannot be read counts as one that does. */
function insideScope(root: string): boolean {
  try {
    for (let at = dirname(resolve(root)); ; at = dirname(at)) {
      if (lstatSync(join(at, SCRATCH_OWNER_FILE), { throwIfNoEntry: false }))
        return true;
      if (dirname(at) === at) return false;
    }
  } catch (error) {
    swallow(error, "an unreadable directory may belong to a scope");
    return true;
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
  /** Runs once with the new root before its owner record or registrations are written. */
  prepareRoot?: (root: string) => void;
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
   * Restores the previous environment, removes `root` and everything under it,
   * and retires the registration this scope made. Idempotent: safe to call
   * from both an exit handler and a test's own teardown.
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
  let releaseAdmission: () => void = () => undefined;
  let root: string;
  try {
    root = mkdtempSync(join(systemTmpdir, prefix));
    try {
      options.prepareRoot?.(root);
      releaseAdmission = scratchAdmission(root);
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
  let releaseRegistration: () => void;
  try {
    releaseRegistration = trackFixtureScope(root, options.fixtureStartup);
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
      if (removed) releaseRegistration();
    },
  };
}

// Leave headroom within a concurrent creator's six-second admission retry.
// All inventory and membership proofs share this deadline.
const STARTUP_SWEEP_MS = 3000;
const DETACHED_TMPDIR_PREFIX = "jig-test-tmp-detached.";
const DETACHED_TMPDIR_NAME =
  /^jig-test-tmp-detached\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_DETACHED_RECORD_BYTES = 4096;

interface DetachedStaging {
  path: string;
  recordFile: string;
}

interface DetachedRecord {
  path: string;
  owner: ProcessIdentity;
}

function readOwnerFile(root: string): ScratchOwner | null {
  try {
    if (
      !lstatSync(join(root, SCRATCH_OWNER_FILE), {
        throwIfNoEntry: false,
      })?.isFile()
    )
      return null;
    return readScratchOwner(root);
  } catch (error) {
    swallow(error, "an unreadable test scratch owner keeps its scope");
    return null;
  }
}

function ownerGone(root: string, deadline: number): boolean {
  const owner = readOwnerFile(root);
  if (!owner || owner.start === null) return false;
  const verdict = isAliveSync(
    { ...ownIdentity(), pid: owner.pid, start: owner.start },
    undefined,
    performance.now() + deadline - currentMs(),
  );
  return verdict.ok && verdict.value.state === "dead";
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

function detachedRoot(registryRoot: string): string {
  return `${registryRoot}.detached`;
}

function isDetachedPath(path: unknown, systemTmpdir: string): path is string {
  return (
    typeof path === "string" &&
    isAbsolute(path) &&
    resolve(path) === path &&
    dirname(path) === resolve(systemTmpdir) &&
    DETACHED_TMPDIR_NAME.test(basename(path))
  );
}

function parseDetachedRecord(
  file: string,
  systemTmpdir: string,
): DetachedRecord | null {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_DETACHED_RECORD_BYTES) return null;
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(value) || value.version !== 1) return null;
    if (!isDetachedPath(value.path, systemTmpdir)) return null;
    const owner = decodeIdentity(value.owner);
    return owner?.start ? { path: value.path, owner } : null;
  } catch (error) {
    swallow(error, "an unreadable detached scratch record is kept");
    return null;
  }
}

function* detachedRecordFiles(
  registryRoot: string,
  deadline: number,
): Generator<string> {
  const dir = detachedRoot(registryRoot);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const entries = opendirSync(dir);
  try {
    while (currentMs() < deadline) {
      const entry = entries.readSync();
      if (entry === null) return;
      if (entry.isFile() && entry.name.endsWith(".json"))
        yield join(dir, entry.name);
    }
  } finally {
    entries.closeSync();
  }
}

function hasDetachedRecords(
  registryRoot: string,
  systemTmpdir: string,
): boolean {
  try {
    const deadline = currentMs() + STARTUP_SWEEP_MS;
    for (const file of detachedRecordFiles(registryRoot, deadline))
      if (parseDetachedRecord(file, systemTmpdir)) return true;
  } catch (error) {
    swallow(error, "cannot inspect detached scratch records");
  }
  return false;
}

function writeDetachedRecord(
  recordFile: string,
  path: string,
  owner: ProcessIdentity,
): void {
  const temporary = `${recordFile}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      JSON.stringify({
        version: 1,
        path,
        owner: encodeIdentity(owner),
      }),
      { flag: "wx", mode: 0o600 },
    );
    renameSync(temporary, recordFile);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function removeDetachedRecord(recordFile: string): void {
  try {
    rmSync(recordFile, { force: true });
  } catch (error) {
    swallow(error, "cannot remove detached scratch record");
  }
}

function removeDetachedStaging(path: string, recordFile: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    removeDetachedRecord(recordFile);
    return;
  }
  if (!stat.isDirectory()) {
    log.warn("Refusing to remove non-directory detached scratch staging", {
      path,
      recordFile,
    });
    return;
  }
  if (
    removeScratchTree(path) &&
    lstatSync(path, { throwIfNoEntry: false }) === undefined
  )
    removeDetachedRecord(recordFile);
}

function createDetachedStaging(
  systemTmpdir: string,
  registryRoot: string,
  owner: ProcessIdentity,
  detached: DetachedStaging[],
): string | null {
  const dir = detachedRoot(registryRoot);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false)
    return null;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const path = join(resolve(systemTmpdir), `${DETACHED_TMPDIR_PREFIX}${id}`);
  const recordFile = join(dir, `${id}.json`);
  writeDetachedRecord(recordFile, path, owner);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    removeDetachedRecord(recordFile);
    throw error;
  }
  detached.push({ path, recordFile });
  return path;
}

async function recoverDetachedRecords(
  systemTmpdir: string,
  registryRoot: string,
  owner: ProcessIdentity,
  detached: DetachedStaging[],
  deadline: number,
  snapshot: typeof processTable,
): Promise<void> {
  for (const recordFile of detachedRecordFiles(registryRoot, deadline)) {
    const record = parseDetachedRecord(recordFile, systemTmpdir);
    if (!record) continue;
    const remaining = deadline - currentMs();
    if (remaining <= 0) return;
    const rows = await snapshot(remaining / 1000);
    if (currentMs() >= deadline) return;
    const alive = judge(record.owner, rows);
    if (!alive.ok || alive.value.state !== "dead") continue;
    writeDetachedRecord(recordFile, record.path, owner);
    detached.push({ path: record.path, recordFile });
  }
}

function ownerMatchesAndDead(
  directory: string,
  scopes: FixtureScope[],
  rows: ProcessRow[] | null,
): boolean {
  const owner = readOwnerFile(directory);
  if (!owner || owner.start === null) return false;
  const absolute = resolve(directory);
  const matching = scopes.filter(
    (scope) =>
      resolve(scope.root) === absolute &&
      scratchOwnerMatches(owner, scope.registeredBy),
  );
  if (matching.length === 0) return false;
  return matching.some((scope) => {
    const alive = judge(scope.registeredBy, rows);
    return alive.ok && alive.value.state === "dead";
  });
}

function visitScopeDirectory(
  root: string,
  directory: string,
  walk: { directories: string[]; rootOwner: boolean },
  scopes: FixtureScope[],
  rows: ProcessRow[] | null,
  deadline: number,
): boolean {
  const entries = scopeEntries(directory);
  if (entries === null) return false;
  for (const entry of entries) {
    if (currentMs() >= deadline) return false;
    if (!visitScopeEntry(root, directory, entry, walk, scopes, rows))
      return false;
  }
  return true;
}

/**
 * Every scratch owner record under `root`, a nested scope's included, must be
 * a regular file whose process is dead and matches a durable registration at
 * that same path: recursive removal deletes nested directories too, so a live,
 * malformed, unregistered or mismatched owner anywhere in the tree keeps the
 * whole tree, and so does a root whose own record is missing. The walk does
 * not follow links, and running out of time is no proof.
 */
async function ownersGone(
  root: string,
  scopes: FixtureScope[],
  deadline: number,
  snapshot: typeof processTable,
): Promise<boolean> {
  const remaining = deadline - currentMs();
  if (remaining <= 0) return false;
  const rows = await snapshot(remaining / 1000);
  const walk = { directories: [root], rootOwner: false };
  for (const directory of walk.directories) {
    if (currentMs() >= deadline) return false;
    if (!visitScopeDirectory(root, directory, walk, scopes, rows, deadline))
      return false;
  }
  return walk.rootOwner && currentMs() < deadline;
}

/** A directory's entries; `null` when it cannot be read, which keeps the tree. */
function scopeEntries(directory: string): Dirent[] | null {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    swallow(error, "an unreadable test scratch scope keeps its tree");
    return null;
  }
}

/** Queue a subdirectory or verify a regular owner record against its registration. */
function visitScopeEntry(
  root: string,
  directory: string,
  entry: Dirent,
  walk: { directories: string[]; rootOwner: boolean },
  scopes: FixtureScope[],
  rows: ProcessRow[] | null,
): boolean {
  if (entry.name === SCRATCH_OWNER_FILE) {
    if (!entry.isFile() || !ownerMatchesAndDead(directory, scopes, rows))
      return false;
    if (directory === root) walk.rootOwner = true;
    return true;
  }
  if (entry.isDirectory()) walk.directories.push(join(directory, entry.name));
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
  ensureStaging: () => string | null,
  deadline: number,
  snapshot: typeof processTable,
): Promise<boolean> {
  try {
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
      return false;
    if (!(await ownersGone(root, scopes, deadline, snapshot))) return false;
    if (!(await fixturesGone(scopes, deadline, snapshot))) return false;
    const staging = ensureStaging();
    if (!staging) return false;
    renameSync(root, join(staging, basename(root)));
    return true;
  } catch (error) {
    swallow(error, "an abandoned test scope could not be detached");
    return false;
  }
}

/**
 * Recover detached trees left by killed startup sweeps, then prove and detach
 * each abandoned candidate alongside every registration inside its tree.
 */
async function detachAbandonedRoots(
  systemTmpdir: string,
  candidates: string[],
  owner: ProcessIdentity,
  detached: DetachedStaging[],
  retired: string[],
  registryRoot: string,
  deadline: number,
): Promise<string[]> {
  // Scratch admission prevents new fixture launches and registrations
  // throughout the batch, so one snapshot can judge its closed memberships.
  let rows: ReturnType<typeof processTable> | undefined;
  const snapshot = (timeout?: number) => (rows ??= processTable(timeout));
  await recoverDetachedRecords(
    systemTmpdir,
    registryRoot,
    owner,
    detached,
    deadline,
    snapshot,
  );
  if (candidates.length === 0 || currentMs() >= deadline) return [];
  const inventory = fixtureScopeInventory(registryRoot, deadline);
  if (!inventory.ok) {
    log.debug("abandoned test scope sweep skipped: fixture inventory", {
      reason: inventory.failure.reason,
    });
    return [];
  }
  let staging: string | null | undefined;
  const ensureStaging = () => {
    if (staging === undefined)
      staging = createDetachedStaging(
        systemTmpdir,
        registryRoot,
        owner,
        detached,
      );
    return staging;
  };
  const reaped: string[] = [];
  for (const root of candidates) {
    if (currentMs() >= deadline) break;
    const absolute = resolve(root);
    const enclosed = inventory.value.filter((scope) =>
      withinFixtureRoot(absolute, scope),
    );
    if (
      !enclosed.some((scope) => resolve(scope.root) === absolute) ||
      !(await detachAbandonedRoot(
        root,
        enclosed,
        ensureStaging,
        deadline,
        snapshot,
      ))
    )
      continue;
    reaped.push(root);
    retireDetachedScopes(enclosed, retired, deadline);
  }
  return reaped;
}

/**
 * Detach abandoned roots into a recorded sibling staging directory outside the
 * new run's scope, then recursively remove them after scratch admission is
 * released. If this run is killed before removal finishes, its own scope stays
 * clean and a later startup sweep recovers the detached staging directory from
 * its durable record once this process has exited.
 */
export async function reapAbandonedTestTmpdirs(
  scope: Pick<TestTmpdirScope, "root" | "systemTmpdir">,
  registryRoot = testFixtureRegistryRoot(),
): Promise<string[]> {
  const retired: string[] = [];
  const detached: DetachedStaging[] = [];
  try {
    const owner = ownIdentity();
    if (!owner.start) return [];
    const candidates = abandonedRoots(scope.systemTmpdir);
    if (
      candidates.length === 0 &&
      !hasDetachedRecords(registryRoot, scope.systemTmpdir)
    )
      return [];
    const deadline = currentMs() + STARTUP_SWEEP_MS;
    return await exclusiveGcLock(
      "scratch",
      () =>
        detachAbandonedRoots(
          scope.systemTmpdir,
          candidates,
          owner,
          detached,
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
    for (const { path, recordFile } of detached) {
      try {
        removeDetachedStaging(path, recordFile);
      } catch (error) {
        log.warn("Cannot remove detached scratch staging", {
          path,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
