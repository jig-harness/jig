/**
 * Where Jig keeps its state on this machine (`~/.local/state/jig`) and how a
 * test run keeps test state out of it.
 *
 * `JIG_STATE_DIR` moves the state directory for this process and anything it
 * starts. The test preloads set it, with `JIG_STATE_DIR_HOME` naming the home
 * it scoped: a process given another home by its test uses that home's state
 * instead, so a test that isolates a child's home still owns its state.
 *
 * While the test preloads are active, `JIG_TEST_STATE_GUARD` names a file
 * where a store opened inside the real state directory is recorded, and
 * `JIG_TEST_STATE_REAL_DIR` names that directory. The fixture registry
 * (`test-fixtures*`) is exempt: the preloads keep their membership store in
 * the real state directory so it spans test processes.
 */
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

type Env = Record<string, string | undefined>;

/** The state directory variable a test preload or a person may set. */
export const JIG_STATE_DIR_ENV = "JIG_STATE_DIR";
/** The home the preload scoped when it set {@link JIG_STATE_DIR_ENV}. */
export const JIG_STATE_DIR_HOME_ENV = "JIG_STATE_DIR_HOME";
/** The default ledger path the test preload scoped. */
export const JIG_DEFAULT_LEDGER_PATH_ENV = "JIG_DEFAULT_LEDGER_PATH";
/** The home the preload scoped when it set {@link JIG_DEFAULT_LEDGER_PATH_ENV}. */
export const JIG_DEFAULT_LEDGER_PATH_HOME_ENV = "JIG_DEFAULT_LEDGER_PATH_HOME";
/** The file where the test state guard records a real-state open. */
export const JIG_TEST_STATE_GUARD_ENV = "JIG_TEST_STATE_GUARD";
/** The real state directory the test state guard watches. */
export const JIG_TEST_STATE_REAL_DIR_ENV = "JIG_TEST_STATE_REAL_DIR";

/** A value with surrounding blankness absent is no value. */
export function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

/** The home directory an environment names, else the operating system's. */
export function homeOf(env: Env): string {
  return nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir();
}

/** The machine's real Jig state directory under `home`, ignoring test scoping. */
export function machineStateDir(home: string): string {
  return join(home, ".local", "state", "jig");
}

/** The machine's real Jig state directory for this environment, ignoring test scoping. */
export function realStateDir(env: Env = process.env): string {
  return machineStateDir(homeOf(env));
}

/**
 * A value the test preload scoped for the home this process still has. A
 * process whose home a test changed has its own state and the scoped value
 * does not apply to it.
 */
function scopedValue(
  env: Env,
  name: string,
  homeName: string,
): string | undefined {
  const explicit = nonEmpty(env[name]);
  if (explicit === undefined) return undefined;
  const witness = nonEmpty(env[homeName]);
  if (witness === undefined) return resolve(explicit);
  const home = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE);
  if (home === undefined || resolve(home) === resolve(witness))
    return resolve(explicit);
  return undefined;
}

/** The state directory this process uses: the scoped override, else its home's. */
export function jigStateDir(env: Env = process.env): string {
  return (
    scopedValue(env, JIG_STATE_DIR_ENV, JIG_STATE_DIR_HOME_ENV) ??
    realStateDir(env)
  );
}

/** A path under this process's Jig state directory. */
export function jigStatePath(...segments: string[]): string {
  const path = join(jigStateDir(), ...segments);
  guardRealStatePath(path);
  return path;
}

/** The scoped default ledger path, when this process still has the home the preload scoped. */
export function scopedLedgerPath(env: Env = process.env): string | undefined {
  return scopedValue(
    env,
    JIG_DEFAULT_LEDGER_PATH_ENV,
    JIG_DEFAULT_LEDGER_PATH_HOME_ENV,
  );
}

export class StateGuardError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(
      `test state guard: a Jig store in the real state directory was opened: ${path}`,
    );
    this.name = "StateGuardError";
    this.path = path;
  }
}

function inside(root: string, path: string): string | null {
  const rel = relative(root, path);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return null;
  return rel;
}

/**
 * Fail the test run, naming `path`, when a test or a child opens a Jig store
 * under the real state directory. The fixture registry's own entries
 * (`test-fixtures*`) are exempt. Outside a test run this does nothing.
 */
export function guardRealStatePath(path: string, env: Env = process.env): void {
  const log = nonEmpty(env[JIG_TEST_STATE_GUARD_ENV]);
  if (log === undefined) return;
  const real = nonEmpty(env[JIG_TEST_STATE_REAL_DIR_ENV]) ?? realStateDir(env);
  const resolved = resolve(path);
  const rel = inside(resolve(real), resolved);
  if (rel === null) return;
  const first = rel.split(sep)[0] ?? "";
  if (first.startsWith("test-fixtures")) return;
  try {
    appendFileSync(log, `${resolved}\n`, { mode: 0o600 });
  } catch {
    // The thrown error still fails this process, and a parent reports it.
  }
  throw new StateGuardError(resolved);
}
