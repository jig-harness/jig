/**
 * A provider account's original transcripts: what its harness keeps of
 * each session under the account's configuration directory (the
 * transcript, file snapshots, debug logs, history; the harness's
 * `sessionStores`), removed once Jig has read what it needs from them.
 *
 * The original can hold anything the pass printed or read, the resolved
 * credential included, and only the process that holds the credential can
 * mask it. So a provider account's `config_dir` is Jig's own: it keeps no
 * session there beyond the launch that made it, except where the harness
 * keeps every session in one store no entry of which is named after a
 * session (Codex's `history.jsonl`), which stays until the account is idle.
 * OpenCode's database is such a store too, and its harness names the
 * command that deletes one session's rows from it (`sessionRemoval`), so a
 * launch's rows leave with its other entries.
 *
 * - **When the launch ends.** The process that holds the credential reads
 *   the launch's cost from its sessions' transcripts, keeps the redacted
 *   copy where the steward asks for one (`transcript-copy.ts`), records the
 *   exit, and then removes every entry of the harness's session stores that
 *   carries one of the launch's session ids, and runs the harness's
 *   `sessionRemoval` command for each of those ids in the account's
 *   environment, under a deadline (`removeLaunchTranscripts`).
 *   Entries of other sessions, which a concurrent launch on the account may
 *   be writing, are left alone.
 * - **After a crash.** A process that dies before that step leaves its
 *   sessions behind, with no redacted copy, since no other process holds
 *   the credential to mask them with. Each tick removes the whole of the
 *   harness's session stores of every provider account no launch record
 *   holds a stage on (`sweepProviderTranscripts`), so what a crash left is
 *   gone by the first tick that finds the account idle. An account that is
 *   never idle keeps a crashed launch's sessions until it is.
 *
 * Both act only on a directory Jig owns: one that holds the marker
 * (`OWNED_MARKER`) the launch's wrapper writes before the account's first
 * stage, and writes only into a directory that is absent or empty then
 * (`claimAccountDirectory`). A `config_dir` that already held anything,
 * such as a person's `~/.claude` or `~/.codex`, is never marked, so nothing
 * in it is ever removed. Nothing here removes or writes outside the
 * account's own directory (the removal command runs on the account's
 * environment), and a failure only says so: the next tick tries again.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  harnessNamed,
  withAccountDirectory,
} from "../../shared/agent-harness/index.ts";
import type { AgentHarness } from "../../shared/agent-harness/port.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { forEachDirEntry } from "../../skills/drive-pr/scripts/lib/quota/types.ts";
import { holds, type LaunchRecord, readLaunches } from "./launches.ts";
import type { MachineAccount } from "./machine-config.ts";

/** The file that says a provider account's directory is Jig's own, so its session stores may be removed. */
export const OWNED_MARKER = ".jig-provider-account";

/** Whether Jig owns `configDir`: it is a real directory holding a regular marker file. */
export function isOwnedAccountDirectory(configDir: string): boolean {
  try {
    const root = resolve(configDir);
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true)
      return false;
    return (
      lstatSync(join(root, OWNED_MARKER), {
        throwIfNoEntry: false,
      })?.isFile() === true
    );
  } catch (error) {
    swallow(error, "provider account directory ownership could not be checked");
    return false;
  }
}

function owned(configDir: string): boolean {
  return isOwnedAccountDirectory(configDir);
}

/**
 * Before a provider account's stage: mark its directory as Jig's when it is
 * absent or empty, creating it; whether Jig owns it. A directory that holds
 * anything and no marker, or a symlink, is someone else's and stays unmarked.
 */
export function claimAccountDirectory(configDir: string): boolean {
  try {
    const root = resolve(configDir);
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (rootStat?.isSymbolicLink()) return false;
    if (owned(root)) return true;
    if (rootStat !== undefined) {
      if (!rootStat.isDirectory() || readdirSync(root).length > 0) return false;
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(root, OWNED_MARKER),
      "Jig removes the sessions kept in this provider account's directory.\n",
      { mode: 0o600 },
    );
    return true;
  } catch (error) {
    swallow(error, "a provider account's directory could not be marked");
    return false;
  }
}

/**
 * Resolve `rel` strictly beneath `root`, distinguishing unsafe paths (escapes,
 * symlinks) from filesystem inspection failures (`ENOTDIR`, `EACCES`, etc.).
 */
export function resolveSafeProfilePath(
  root: string,
  rel: string,
): Outcome<string, "unsafe-path" | "io"> {
  const parts = rel.split(/[\\/]/);
  if (
    rel === "" ||
    isAbsolute(rel) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  )
    return failed("unsafe-path", `${rel} is not a relative profile path`);
  const target = resolve(root, rel);
  const within = relative(root, target);
  if (within === "" || within.startsWith("..") || isAbsolute(within))
    return failed("unsafe-path", `${rel} escapes the claimed profile`);
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    const stat = attempt(
      "io",
      `${rel} in the claimed profile could not be inspected`,
      () => lstatSync(cursor, { throwIfNoEntry: false }),
    );
    if (!stat.ok) return stat;
    if (stat.value?.isSymbolicLink())
      return failed(
        "unsafe-path",
        `${rel} in the claimed profile crosses a symbolic link`,
      );
  }
  return ok(target);
}

/** A regular-file target beneath `root`, distinguishing unsafe paths from I/O errors. */
export function resolveSafePinTarget(
  root: string,
  rel: string,
): Outcome<string, "unsafe-path" | "io"> {
  const resolved = resolveSafeProfilePath(root, rel);
  if (!resolved.ok) return resolved;
  const stat = attempt(
    "io",
    `${rel} in the claimed profile could not be inspected`,
    () => lstatSync(resolved.value, { throwIfNoEntry: false }),
  );
  if (!stat.ok) return stat;
  if (stat.value?.isDirectory())
    return failed(
      "unsafe-path",
      `${rel} in the claimed profile is a directory`,
    );
  if (stat.value !== undefined && !stat.value.isFile())
    return failed(
      "unsafe-path",
      `${rel} in the claimed profile is not a regular file`,
    );
  return resolved;
}

/**
 * What `rel` beneath a claimed profile holds now, or `null` when it is absent.
 * Refuses what `resolveSafePinTarget` refuses, so a FIFO or device where a file
 * belongs can never block the read.
 */
export function readProfileText(
  root: string,
  rel: string,
): Outcome<string | null, "pin-write"> {
  const target = resolveSafePinTarget(root, rel);
  if (!target.ok)
    return failed("pin-write", target.failure.reason, target.failure.cause);
  return attempt(
    "pin-write",
    `${rel} in the claimed profile could not be read`,
    () => {
      try {
        return readFileSync(target.value, "utf8");
      } catch (error) {
        if (errnoCode(error) === "ENOENT") return null;
        throw error;
      }
    },
  );
}

/** Resolve `rel` strictly beneath `root`, refusing escapes and symlinks. */
function safeProfilePath(root: string, rel: string): string | null {
  const parts = rel.split(/[\\/]/);
  if (
    rel === "" ||
    isAbsolute(rel) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  )
    return null;
  const target = resolve(root, rel);
  const within = relative(root, target);
  if (within === "" || within.startsWith("..") || isAbsolute(within))
    return null;
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink())
      return null;
  }
  return target;
}

/** A file path beneath the profile, with the same containment checks. */
function safePinTarget(root: string, rel: string): string | null {
  const target = safeProfilePath(root, rel);
  return target === null ||
    lstatSync(target, { throwIfNoEntry: false })?.isDirectory()
    ? null
    : target;
}

/** What publishing a profile file did: written, or refused because another writer changed it. */
type PinPublication = "written" | "conflict";

/** What `target` holds now, or `null` when it is absent. */
function currentPinText(target: string): string | null {
  try {
    return readFileSync(target, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** Whether `target` already holds exactly `content`. */
function holdsPinText(target: string, content: string | Uint8Array): boolean {
  return (
    typeof content === "string" &&
    lstatSync(target, { throwIfNoEntry: false })?.isFile() === true &&
    readFileSync(target, "utf8") === content
  );
}

/**
 * Link `tmp` at `target` only if nothing is there. `EEXIST` is the ordinary
 * "another writer got there first": a file already holding `content` counts as
 * written, a differing one is a conflict when `strict` and rethrows otherwise.
 */
function publishNewPinFile(
  tmp: string,
  target: string,
  content: string | Uint8Array,
  strict: boolean,
): PinPublication {
  try {
    linkSync(tmp, target);
    return "written";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (holdsPinText(target, content)) return "written";
    if (strict) return "conflict";
    throw error;
  }
}

/**
 * Write `content` to `target` atomically via a private sibling temp file.
 *
 * `expected` is the text its writer planned from: `null` for a file it planned
 * to create, a string for one it planned to replace. An absent file is
 * created exclusively (`link`), so one another writer creates is never
 * replaced: the create itself is the test. An existing file is compared
 * immediately before its atomic replacement; the comparison and the rename
 * are still two operations, since the platform offers no compare-and-rename,
 * so a writer that takes no lock can land between them. Jig's own writers are
 * serialized by the profile lock. `undefined` writes unconditionally, unless
 * `preserveExisting` makes the create tolerant of the file already holding
 * `content`.
 */
function writeAtomicPinFile(
  target: string,
  content: string | Uint8Array,
  expected?: string | null,
  preserveExisting = false,
): PinPublication {
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tmp = join(
    parent,
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    if (expected === undefined && !preserveExisting) {
      renameSync(tmp, target);
      return "written";
    }
    if (expected !== null && expected !== undefined) {
      if (currentPinText(target) !== expected) return "conflict";
      renameSync(tmp, target);
      return "written";
    }
    return publishNewPinFile(tmp, target, content, expected === null);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Atomically write profile files beneath a claimed provider account directory,
 * returning the failing relative path and underlying cause on any error.
 *
 * `expected` makes each replacement conditional: the file's current text must
 * still be the text its writer planned from (`null` for a file it planned to
 * create). A file another writer changed in the meantime is left as it is and
 * the write fails as `pin-write-conflict`, so a harness session or an operator
 * updating the same file is never silently overwritten; the caller replans
 * from the new contents and writes again. An absent file is created
 * exclusively, so one another writer creates after planning is never replaced;
 * an existing file is compared immediately before its atomic replacement.
 */
export function writeProviderPinFiles(
  configDir: string,
  files: Readonly<Record<string, string>>,
  preserveExisting = false,
  expected?: Readonly<Record<string, string | null>>,
): Outcome<void, "pin-write" | "pin-write-conflict"> {
  if (!owned(configDir))
    return failed(
      "pin-write",
      "the provider profile directory is not Jig-owned",
    );
  const root = resolve(configDir);
  for (const [rel, content] of Object.entries(files)) {
    const target = resolveSafePinTarget(root, rel);
    if (!target.ok)
      return failed("pin-write", target.failure.reason, target.failure.cause);
    const planned =
      expected !== undefined && Object.hasOwn(expected, rel)
        ? expected[rel]
        : undefined;
    const written = attempt(
      "pin-write",
      `${rel} in the claimed profile could not be written`,
      () =>
        writeAtomicPinFile(target.value, content, planned, preserveExisting),
    );
    if (!written.ok) return written;
    if (written.value === "conflict")
      return failed(
        "pin-write-conflict",
        `${rel} in the claimed profile changed after Jig planned its update; the file was left as it is`,
      );
  }
  return ok(undefined);
}

/**
 * Atomically materialize a harness's provider-pin configuration files
 * (`providerPinFiles`) beneath a claimed provider account directory before its
 * stage starts. Refuses unowned directories, escaping paths and symlinks;
 * returns `false` on any failure so the caller fails closed.
 */
export function materializeProviderPinFiles(
  configDir: string,
  files: Readonly<Record<string, string>>,
  preserveExisting = false,
): boolean {
  const written = writeProviderPinFiles(configDir, files, preserveExisting);
  if (!written.ok) {
    swallow(written.failure.cause, written.failure.reason);
    return false;
  }
  return true;
}

/**
 * Before a provider account's stage: copy each of the host's `files`
 * (`hostFiles`, profile path to the host's path) beneath the claimed
 * directory, removing the copy of one the host does not have. Refuses what
 * `materializeProviderPinFiles` refuses; why it could not, naming the file
 * and the cause, or `null`.
 */
export function mirrorHostFiles(
  configDir: string,
  files: Readonly<Record<string, string>>,
): string | null {
  if (!owned(configDir)) return "its directory is not Jig's own";
  const root = resolve(configDir);
  for (const [rel, source] of Object.entries(files)) {
    try {
      const target = safePinTarget(root, rel);
      if (target === null) return `${rel} is not a file beneath its directory`;
      if (statSync(source, { throwIfNoEntry: false })?.isFile() === true)
        writeAtomicPinFile(target, readFileSync(source));
      else rmSync(target, { force: true });
    } catch (error) {
      return `${source} could not be copied to ${rel}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return null;
}

/**
 * The first of `files` that exists beneath the profile without Jig's `marker`:
 * the operator's own, which a refresh must not replace. `null` when none does.
 * Throws when an existing file cannot be read.
 */
export function operatorProfileFile(
  configDir: string,
  files: readonly string[],
  marker: string,
): string | null {
  const root = resolve(configDir);
  return (
    files.find((rel) => {
      const path = safePinTarget(root, rel);
      return (
        path !== null &&
        lstatSync(path, { throwIfNoEntry: false })?.isFile() === true &&
        !readFileSync(path, "utf8").includes(marker)
      );
    }) ?? null
  );
}

/**
 * Remove only obsolete skill definitions marked as managed by Jig. Other
 * files in the harness's skill directory belong to the profile's operator.
 */
export function pruneProviderSkills(
  configDir: string,
  directory: string,
  current: ReadonlySet<string>,
  marker: string,
): boolean {
  if (!owned(configDir)) return false;
  const root = resolve(configDir);
  try {
    const target = safeProfilePath(root, directory);
    if (target === null) return false;
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (!entry.isDirectory() || current.has(entry.name)) continue;
      const path = safePinTarget(root, join(directory, entry.name, "SKILL.md"));
      if (
        path === null ||
        !lstatSync(path, { throwIfNoEntry: false })?.isFile()
      )
        continue;
      if (readFileSync(path, "utf8").includes(marker))
        rmSync(path, { force: true });
    }
    return true;
  } catch (error) {
    swallow(error, "obsolete provider skill definitions could not be removed");
    return false;
  }
}

/** Whether `path` is a directory, not following a link; an absent path is not. */
function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The most entries one removal visits, so a directory of any size costs a bounded walk. */
const MOST_ENTRIES = 20_000;

/** Remove, under each of `stores` in `configDir`, every entry whose name carries one of `sessions`; how many went. */
function removeSessionEntries(
  configDir: string,
  stores: readonly string[],
  sessions: readonly string[],
): number {
  const ids = sessions.filter((session) => session !== "");
  if (ids.length === 0) return 0;
  let seen = 0;
  let removed = 0;
  const walk = (dir: string): void => {
    forEachDirEntry(dir, (entry) => {
      if (++seen > MOST_ENTRIES) return false;
      const path = join(dir, entry.name);
      if (ids.some((id) => entry.name.includes(id))) {
        rmSync(path, { recursive: true, force: true });
        removed++;
      } else if (entry.isDirectory()) walk(path);
      return seen <= MOST_ENTRIES;
    });
  };
  // A store that is one file (`history.jsonl`) holds every session's lines, and stays for the idle sweep.
  for (const store of stores)
    if (isDirectory(join(configDir, store))) walk(join(configDir, store));
  return removed;
}

/** Runs `argv` in `cwd` with exactly `env`, within `timeoutMs`; whether it exited 0. */
export type SessionRemovalRun = (
  argv: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
) => boolean;

/** The marker file that keeps the idle sweep off an account while its launch's removal commands run. */
const REMOVING_MARKER = ".jig-removing-sessions";
let markerCount = 0;

/**
 * Mark `record`'s account directory as being cleaned, so the idle sweep
 * leaves its database alone. Each claim is its own file, so concurrent
 * launches on one account never release each other's. Take it before the
 * launch's exit is recorded (which frees the account's slot); the returned
 * function releases it.
 */
export function claimSessionRemoval(
  record: Pick<LaunchRecord, "provider" | "configDir">,
): () => void {
  if (record.provider === undefined || !owned(record.configDir))
    return () => undefined;
  const marker = join(
    record.configDir,
    `${REMOVING_MARKER}.${process.pid}.${++markerCount}`,
  );
  try {
    mkdirSync(record.configDir, { recursive: true });
    writeFileSync(marker, String(currentMs()));
  } catch (error) {
    swallow(error, "a removal marker was not written");
  }
  return () => rmSync(marker, { force: true });
}

/** Whether `configDir` holds a removal marker younger than the longest removal can take. */
function removing(configDir: string): boolean {
  try {
    return readdirSync(configDir).some((name) => {
      if (!name.startsWith(REMOVING_MARKER)) return false;
      try {
        const age = currentMs() - statSync(join(configDir, name)).mtimeMs;
        return age < 2 * REMOVALS_TIMEOUT_MS;
      } catch (error) {
        swallow(error, "no removal marker was read");
        return false;
      }
    });
  } catch (error) {
    swallow(error, "no removal marker was listed");
    return false;
  }
}

/** The longest one session's removal command may take. */
const REMOVAL_TIMEOUT_MS = 15_000;
/** The longest a launch's removal commands may take together. */
const REMOVALS_TIMEOUT_MS = 60_000;

/** The host variables a removal command keeps: where programs and the home are, nothing that may hold a credential. */
const REMOVAL_HOST = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "SystemRoot",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
] as const;

/** The last line of a removal command's error output, else its exit. */
function removalFailure(ran: {
  stderr: string | null;
  status: number | null;
  signal: NodeJS.Signals | null;
}): string {
  const tail = (ran.stderr ?? "").trim().split("\n").at(-1)?.trim();
  return tail || `exit ${ran.status ?? ran.signal}`;
}

function spawnRemoval(
  argv: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): boolean {
  const [name, ...rest] = argv;
  if (name === undefined) return false;
  // A bare program name is resolved on the removal environment's own PATH: on Windows
  // `spawnSync` cannot run npm's `.cmd` shim directly, so that shim runs through `cmd`
  // with arguments limited to plain words, never a shell-interpreted string.
  const found = Bun.which(name, { PATH: env.PATH ?? env.Path ?? "" }) ?? name;
  const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(found);
  if (shim && !rest.every((arg) => /^[\w.:@-]+$/.test(arg))) {
    console.error(
      `jig dispatch run: ${name} did not remove the session: an argument is not a plain word`,
    );
    return false;
  }
  const program = shim ? (process.env.ComSpec ?? "cmd.exe") : found;
  const args = shim ? ["/d", "/s", "/c", found, ...rest] : rest;
  const ran = spawnSync(program, args, {
    cwd,
    env,
    timeout: timeoutMs,
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    windowsHide: true,
  });
  if (ran.error === undefined && ran.status === 0) return true;
  const why = ran.error?.message ?? removalFailure(ran);
  console.error(
    `jig dispatch run: ${argv.slice(0, 3).join(" ")} ${argv.at(-1) ?? ""} did not remove the session: ${why}`,
  );
  return false;
}

/** Run the harness's `sessionRemoval` for each of `ids` in the account's environment; how many it removed. */
function removeStoredSessions(
  configDir: string,
  harness: AgentHarness,
  ids: readonly string[],
  run: SessionRemovalRun,
): number {
  const removal = harness.environment.sessionRemoval;
  if (removal === undefined) return 0;
  const host: Record<string, string> = {};
  for (const name of REMOVAL_HOST) {
    const value = process.env[name];
    if (value !== undefined) host[name] = value;
  }
  const env = withAccountDirectory(host, harness, configDir, { ...host });
  const deadline = currentMs() + REMOVALS_TIMEOUT_MS;
  let removed = 0;
  const pending = [...new Set(ids)].filter((id) => removal(id) !== null);
  for (const [at, id] of pending.entries()) {
    const left = deadline - currentMs();
    if (left < 1) {
      console.error(
        `jig dispatch run: the session removal deadline ran out; ${pending.length - at} session(s) stay in the account's database until its idle sweep`,
      );
      break;
    }
    const argv = removal(id);
    if (
      argv !== null &&
      run(argv, env, configDir, Math.min(REMOVAL_TIMEOUT_MS, left))
    )
      removed++;
  }
  return removed;
}

/**
 * In the process that ends a provider account's launch, once its cost is
 * read and its copy kept: remove what the harness kept of the launch's
 * `sessions` under the account's directory, its entries and, where the
 * harness keeps every session in one database, the sessions' rows there;
 * how many entries and sessions went. Nothing for a subscription account's
 * launch, whose directory is the host's login.
 */
export function removeLaunchTranscripts(
  record: Pick<LaunchRecord, "provider" | "vendor" | "configDir">,
  sessions: readonly string[],
  run: SessionRemovalRun = spawnRemoval,
  release?: () => void,
): number {
  if (record.provider === undefined || !owned(record.configDir)) {
    release?.();
    return 0;
  }
  const harness = harnessNamed(record.vendor);
  if (harness === null) {
    release?.();
    return 0;
  }
  const done = release ?? claimSessionRemoval(record);
  const ids = sessions.filter((session) => session !== "");
  let removed = 0;
  try {
    removed += removeSessionEntries(
      record.configDir,
      harness.environment.sessionStores,
      ids,
    );
  } catch (error) {
    swallow(error, "a provider launch's transcripts were not all removed");
  }
  try {
    removed += removeStoredSessions(record.configDir, harness, ids, run);
  } catch (error) {
    swallow(error, "a provider launch's stored sessions were not all removed");
  } finally {
    done();
  }
  return removed;
}

/**
 * At a tick: remove the harness's session stores of every provider account
 * in `accounts` whose directory Jig owns and that no launch record holds a
 * stage on, whatever a launch
 * that crashed left there; the accounts swept. A launch table that does not
 * read whole sweeps nothing, since an account it hides may be busy.
 */
export async function sweepProviderTranscripts(
  accounts: readonly MachineAccount[],
  root?: string,
): Promise<string[]> {
  const providers = accounts.filter((a) => a.provider !== undefined);
  if (providers.length === 0) return [];
  try {
    const { records, unreadable } = await readLaunches(root);
    if (unreadable.length > 0) return [];
    const busy = new Set(
      records.filter((r) => holds(r.state)).map((r) => r.record.configDir),
    );
    const swept: string[] = [];
    for (const account of providers) {
      const harness = harnessNamed(account.vendor);
      if (
        harness === null ||
        busy.has(account.configDir) ||
        removing(account.configDir) ||
        !owned(account.configDir)
      )
        continue;
      for (const store of harness.environment.sessionStores)
        rmSync(join(account.configDir, store), {
          recursive: true,
          force: true,
        });
      swept.push(account.name);
    }
    return swept;
  } catch (error) {
    swallow(error, "provider accounts' transcripts were not swept");
    return [];
  }
}
