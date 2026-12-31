/**
 * Where Jig keeps a person's own files on this machine: the Jig home
 * (`~/.jig`) and the state directory (`~/.local/state/jig`), and how a test
 * run keeps test state out of the latter. It imports nothing of Jig's, so a
 * program that only has to find those directories does not load the
 * configuration reader (`config-layers.ts`) to do it.
 *
 * `JIG_STATE_DIR` moves the state directory for this process and anything it
 * starts. The test preloads set it, with `JIG_STATE_DIR_HOME` naming the home
 * it scoped: a process given another home by its test uses that home's state
 * instead, so a test that isolates a child's home still owns its state.
 *
 * While the test preloads are active, `JIG_TEST_STATE_GUARD` names a file
 * where a store opened inside the real state directory is recorded, and
 * `JIG_TEST_STATE_REAL_DIR` names that directory, followed by those of the
 * test runs that started this one (a path list). The fixture registry
 * (`test-fixtures*`) is exempt: the preloads keep their membership store in
 * the real state directory so it spans test processes.
 *
 * Three roots stay under the home whatever `JIG_STATE_DIR` names, because
 * processes this variable does not reach meet in them: the Orca guard (the
 * external Orca plugin reads it), the gc locks beside the fixture registry,
 * and the host id file. Their modules resolve them from `homedir()` alone.
 */
import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

type Env = Record<string, string | undefined>;

/**
 * A layer-selection variable's value, or undefined when it is unset or
 * blank: how every such variable (`JIG_HOME`, `JIG_OVERLAY`,
 * `JIG_USER_LAYER`) is read, here and by a reader that selects the layers of
 * another machine from that machine's environment.
 */
export function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** The checkout a drive names to its passes; `undefined` outside a drive. */
export function drivenCheckout(env: Env = process.env): string | undefined {
  return nonEmpty(env.DRIVE_PR_TARGET) && nonEmpty(env.DRIVE_PR_WORKTREE);
}

/**
 * The Jig home directory: `JIG_HOME`, else `~/.jig`. In a drive a relative one
 * starts at the driven checkout, wherever the shell of a pass stands.
 */
export function jigHome(env: Env = process.env): string {
  const explicit = nonEmpty(env.JIG_HOME);
  if (explicit === undefined) return join(homedir(), ".jig");
  return resolve(drivenCheckout(env) ?? "", explicit);
}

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

/** A value with surrounding blankness trimmed, absent when blank. */
function trimmed(value: string | undefined): string | undefined {
  return nonEmpty(value)?.trim();
}

/**
 * The home an environment names: on Windows `USERPROFILE` before `HOME`, as
 * `homedir()` and the Orca guard contract read it (a Unix-style shell there
 * may set `HOME` to another directory), elsewhere `HOME` first.
 */
function envHome(env: Env, platform: NodeJS.Platform): string | undefined {
  const home = trimmed(env.HOME);
  const profile = trimmed(env.USERPROFILE);
  return platform === "win32" ? (profile ?? home) : (home ?? profile);
}

/** The home directory an environment names, else the operating system's. */
export function homeOf(
  env: Env,
  platform: NodeJS.Platform = process.platform,
): string {
  return envHome(env, platform) ?? homedir();
}

/** The machine's real Jig state directory under `home`, ignoring test scoping. */
export function machineStateDir(home: string): string {
  return join(home, ".local", "state", "jig");
}

/** The machine's real Jig state directory for this environment, ignoring test scoping. */
function realStateDir(env: Env = process.env): string {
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
  const explicit = trimmed(env[name]);
  if (explicit === undefined) return undefined;
  const witness = trimmed(env[homeName]);
  if (witness === undefined) return resolve(explicit);
  const home = envHome(env, process.platform);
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

/** The directory holding `path`, through its links where it exists. */
function parentOf(path: string): string {
  try {
    return realpathSync.native(dirname(path));
  } catch {
    return dirname(path);
  }
}

/** At most this many symbolic links are followed for one path. */
const MAX_LINKS = 40;

/**
 * `path` with its symbolic links resolved: the existing part through the
 * system's `realpath` (it follows a link before a `..` after it, where the
 * JavaScript `realpathSync` normalizes first), a dangling link through its
 * target, and the part not yet created as spelled, so a store opened through
 * a link is judged where it is.
 */
function physical(path: string): string {
  // Kept unnormalized: `link/..` is the parent of the link's target, which a
  // lexical `resolve` would turn into the link's own directory.
  let head = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  const tail: string[] = [];
  for (let links = 0; ; ) {
    try {
      return join(realpathSync.native(head), ...tail);
    } catch {
      // Not there yet, or a link whose target is not there yet.
    }
    let target: string | undefined;
    try {
      target = readlinkSync(head);
    } catch {
      target = undefined;
    }
    if (target !== undefined && links < MAX_LINKS) {
      links += 1;
      head = isAbsolute(target) ? target : `${parentOf(head)}${sep}${target}`;
      continue;
    }
    const parent = dirname(head);
    if (parent === head) return join(head, ...tail);
    tail.unshift(basename(head));
    head = parent;
  }
}

/**
 * The value of {@link JIG_TEST_STATE_REAL_DIR_ENV} naming `dirs`: a JSON array,
 * so a directory name holding the platform's path delimiter stays whole.
 */
export function formatRealStateDirs(dirs: readonly string[]): string {
  return JSON.stringify([...new Set(dirs.filter((dir) => dir !== ""))]);
}

/**
 * The real state directories a {@link JIG_TEST_STATE_REAL_DIR_ENV} value
 * names: a JSON array of paths, or else the value itself as one path.
 * Undefined when it names none: an empty value, or a JSON array that is empty
 * or holds anything but non-empty strings.
 */
export function parseRealStateDirs(
  value: string | undefined,
): string[] | undefined {
  const text = value?.trim() ?? "";
  if (text === "") return undefined;
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON: a directory whose name starts with a bracket.
      return [text];
    }
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((dir) => typeof dir === "string" && dir !== "")
      ? parsed
      : undefined;
  }
  return [text];
}

/** Where `path` lies under the real state directory, as spelled or through links; null when outside. */
function realStateEntry(real: string, path: string): string | null {
  return (
    inside(resolve(real), resolve(path)) ??
    inside(physical(real), physical(path))
  );
}

/**
 * Fail the test run, naming `path`, when a test or a child opens a Jig store
 * under the real state directory, as spelled or through a symbolic link. The
 * fixture registry's own entries (`test-fixtures*`) are exempt. Outside a
 * test run this does nothing. When the guard log cannot record the path, the
 * process's own exit status fails instead, since a caller may catch the
 * thrown error.
 */
export function guardRealStatePath(path: string, env: Env = process.env): void {
  const log = trimmed(env[JIG_TEST_STATE_GUARD_ENV]);
  if (log === undefined) return;
  // A value naming no directory falls back to this home's, so a malformed
  // value never leaves the guard watching nothing.
  const reals = parseRealStateDirs(env[JIG_TEST_STATE_REAL_DIR_ENV]) ?? [
    realStateDir(env),
  ];
  // Each root judges the fixture exemption for itself: a path exempt under
  // one root may still be an ordinary store under another.
  const forbidden = reals.some((real) => {
    const rel = realStateEntry(real, path);
    return (
      rel !== null && !(rel.split(sep)[0] ?? "").startsWith("test-fixtures")
    );
  });
  if (!forbidden) return;
  // Recorded as spelled, made absolute but not normalized, so a run that
  // reads it again judges a `link/..` where the filesystem took it.
  const error = new StateGuardError(
    isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`,
  );
  try {
    appendFileSync(log, `${error.path}\n`, { mode: 0o600 });
  } catch (reason) {
    process.exitCode = 1;
    process.stderr.write(
      `${error.message}\n(the guard log ${log} could not record it: ${String(reason)})\n`,
    );
  }
  throw error;
}

/**
 * The reader of a guard log: each call returns the paths appended since the
 * previous call. It never truncates or removes the log and keeps its place
 * by byte offset, so a line a child appends during a read is returned by the
 * next call, and a line still being written waits for its newline.
 */
export function guardLogReader(log: string): () => string[] {
  let offset = 0;
  return () => {
    let fd: number;
    try {
      fd = openSync(log, "r");
    } catch (error) {
      // No log yet is no violation; a log that cannot be read is a failure.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const size = fstatSync(fd).size;
      if (size <= offset) return [];
      const buffer = Buffer.alloc(size - offset);
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      const end = buffer.subarray(0, read).lastIndexOf(0x0a);
      if (end < 0) return [];
      offset += end + 1;
      return buffer
        .subarray(0, end)
        .toString("utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    } finally {
      closeSync(fd);
    }
  };
}
