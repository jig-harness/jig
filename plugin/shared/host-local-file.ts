/**
 * A host's own declaration file, read failing closed
 * ([ADR-0028](../../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)):
 * a file a person keeps beside the machine file, never committed and never
 * sent anywhere, such as `$JIG_HOME/priorities.local.yaml`.
 *
 * A path with nothing at it is absent, once every symbolic link on the way to
 * its missing component passes the link rules below; a dangling symbolic link
 * is refused rather than read as absent. Any other path is resolved to its
 * real target.
 * The target is opened once and every byte comes from that open file, which
 * must be a regular file. The reader then refuses a file, its directory or
 * any ancestor directory up to the filesystem root that anyone but its owner
 * may write, or that someone other than the reader's user or `root` owns (a
 * sticky directory such as `/tmp` is no exception), and a target Git tracks
 * in any working tree it lies in, a nested one's or an outer one's. Every symbolic link the path passes through is held to
 * the same rules: another user's link, a link in a directory anyone but its
 * owner may write, and a link Git tracks are refused, so a checkout cannot
 * point the path at another of the reader's files. The open file's device
 * and inode are compared with the resolved path's before and after the Git
 * check, so a link or directory swapped up to the end of the check is a
 * refusal too.
 *
 * Windows keeps ownership in access-control lists, which this reader does
 * not read yet, so a present file is refused there.
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { swallow } from "./errors.ts";
import { failed, ok, type Outcome } from "./outcome.ts";

/** The largest file the reader reads: a declaration file is a few kilobytes. */
const MAX_BYTES = 1024 * 1024;

/** How long the Git check may take. */
const GIT_TIMEOUT_MS = 10_000;

/** The administrative user, whose files and directories are trusted with the reader's own. */
const ROOT_UID = 0;

/** The most symbolic links followed on one path, as the kernel's own bound. */
const MAX_LINKS = 40;

export type HostFileCode = "host-file-unreadable" | "host-file-unsafe";

/** What was read: the file's text and the real path it came from. */
export interface HostFile {
  path: string;
  realPath: string;
  text: string;
}

/** What a test replaces: the platform, the reader's user and the Git program. */
export interface HostFileOptions {
  platform?: NodeJS.Platform;
  uid?: number;
  git?: string;
  /** The largest file read, `MAX_BYTES` by default. */
  maxBytes?: number;
  /** Read as UTF-8 that must be valid, so a file that is not is refused. */
  strict?: boolean;
}

/** The file at `path`: its text, `null` when nothing is there, or why it is refused. */
export function readHostLocalFile(
  path: string,
  options: HostFileOptions = {},
): Outcome<HostFile | null, HostFileCode> {
  let link: Stats;
  try {
    link = lstatSync(path);
  } catch (error) {
    if (code(error) !== "ENOENT")
      return unreadable(`${path} cannot be read: ${message(error)}`);
    return absentOutcome(path, options);
  }
  if ((options.platform ?? process.platform) === "win32")
    return unsafe(
      `${path}: its owner and permissions cannot be checked on Windows, so it is not read`,
    );
  let realPath: string;
  try {
    realPath = realpathSync(path);
  } catch (error) {
    return link.isSymbolicLink()
      ? unsafe(
          `${path} is a symbolic link whose target does not resolve: ${message(error)}`,
        )
      : unreadable(`${path} cannot be resolved: ${message(error)}`);
  }
  let fd: number;
  try {
    fd = openSync(
      realPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return unreadable(`${realPath} cannot be opened: ${message(error)}`);
  }
  try {
    return readOpen(fd, path, realPath, options);
  } finally {
    closeSync(fd);
  }
}

/**
 * A missing `path`: absent, unless a directory link above it does not
 * resolve or cannot be trusted. Each link on the way to the missing
 * component is held to the rules a present file's links are, so a repointed
 * directory link is never read as "nothing there".
 */
function absentOutcome(
  path: string,
  options: HostFileOptions,
): Outcome<null, HostFileCode> {
  const dangling = danglingAbove(path);
  if (dangling !== null)
    return unsafe(
      `${dangling}, a directory above ${path}, is a symbolic link whose target does not resolve`,
    );
  if ((options.platform ?? process.platform) === "win32") {
    const link = linkOnTheWay(path);
    return link === null
      ? ok(null)
      : unsafe(
          `${link}, on the way to ${path}, is a link or cannot be inspected, and its owner and permissions cannot be checked on Windows, so ${path} is not read as absent`,
        );
  }
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const links = linkProblem(path, uid, options.git, true);
  return links === null ? ok(null) : unsafe(links);
}

/** The first symbolic link or junction among the existing components of `path`, or `null`. */
function linkOnTheWay(path: string): string | null {
  const full = resolve(path);
  // The walk starts at the path's own root: a drive or a share on Windows.
  let at = parse(full).root;
  for (const part of componentsOf(full.slice(at.length))) {
    at = join(at, part);
    let stats: Stats;
    try {
      stats = lstatSync(at);
    } catch (error) {
      // Missing: nothing further down exists. Anything else cannot be verified.
      return code(error) === "ENOENT" ? null : at;
    }
    if (stats.isSymbolicLink()) return at;
  }
  return null;
}

/**
 * The nearest existing path above a missing `path` when it is a symbolic
 * link that does not resolve (a `$JIG_HOME` pointing nowhere), else `null`:
 * a missing file under a dangling link is refused, never read as absent.
 */
function danglingAbove(path: string): string | null {
  return nearestDanglingLink(dirname(path));
}

/**
 * Walk up from `start` to the nearest path that exists, and return it when it
 * is a symbolic link whose target does not resolve, else `null`. A reader
 * that met a missing file asks this first, so a dangling link at the file or
 * above it is refused rather than read as absent.
 */
export function nearestDanglingLink(start: string): string | null {
  for (let at = start; ; ) {
    const stats = lstatOrNull(at);
    if (stats !== null) return isDangling(at, stats) ? at : null;
    const parent = dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    swallow(error, `${path} is missing or cannot be inspected; looking above`);
    return null;
  }
}

function isDangling(path: string, stats: Stats): boolean {
  if (!stats.isSymbolicLink()) return false;
  try {
    realpathSync(path);
    return false;
  } catch (error) {
    swallow(error, `${path} is a symbolic link whose target does not resolve`);
    return true;
  }
}

/** The largest file `options` reads. */
function limitOf(options: HostFileOptions): number {
  return options.maxBytes ?? MAX_BYTES;
}

function readOpen(
  fd: number,
  path: string,
  realPath: string,
  options: HostFileOptions,
): Outcome<HostFile, HostFileCode> {
  const opened = fstatSync(fd);
  if (!opened.isFile())
    return unsafe(`${realPath} is not a regular file, so it is not read`);
  const limit = limitOf(options);
  if (opened.size > limit)
    return unsafe(`${realPath} is larger than ${limit} bytes`);
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const owner = ownershipProblem(realPath, opened, uid);
  if (owner !== null) return unsafe(owner);
  const swapped = identityProblem(realPath, opened);
  if (swapped !== null) return swapped;
  const tracked = hostLocalTrackingProblem(realPath, options.git);
  if (tracked !== null) return unsafe(tracked);
  const after = identityProblem(realPath, opened);
  if (after !== null) return after;
  const links =
    linkProblem(path, uid, options.git) ?? resolvesElsewhere(path, realPath);
  if (links !== null) return unsafe(links);
  return readBounded(fd, path, realPath, limit, options.strict === true);
}

/** The open file's text, refused when it holds more than `limit` bytes, however much it grew since it was opened. */
function readBounded(
  fd: number,
  path: string,
  realPath: string,
  limit: number,
  strict: boolean,
): Outcome<HostFile, HostFileCode> {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  try {
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > limit)
        return unsafe(`${realPath} is larger than ${limit} bytes`);
    }
  } catch (error) {
    return unreadable(`${realPath} cannot be read: ${message(error)}`);
  }
  const bytes = buffer.subarray(0, length);
  let text: string;
  try {
    text = strict
      ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      : bytes.toString("utf8");
  } catch (error) {
    return unreadable(`${realPath} is not valid UTF-8 text: ${message(error)}`);
  }
  return ok({ path, realPath, text });
}

/** Why the open file is no longer the one at its resolved path, or `null`. */
function identityProblem(
  realPath: string,
  opened: Stats,
): { ok: false; failure: { code: HostFileCode; reason: string } } | null {
  let now: Stats;
  try {
    now = statSync(realPath);
  } catch (error) {
    return unsafe(`${realPath} changed while it was read: ${message(error)}`);
  }
  return now.dev === opened.dev && now.ino === opened.ino
    ? null
    : unsafe(`${realPath} was replaced while it was read`);
}

/**
 * Why the file or a directory above it is not the reader's own: another
 * user owns it, or someone other than its owner may write it.
 */
function ownershipProblem(
  realPath: string,
  opened: Stats,
  uid: number,
): string | null {
  const fileProblem = statProblem(realPath, opened, uid, "file");
  if (fileProblem !== null) return fileProblem;
  return directoryChainProblem(dirname(realPath), realPath, uid);
}

/**
 * Why `dir` or a directory above it is not the reader's own, or `null`.
 * `dir` is a resolved path, so its ancestors are the ones the kernel uses.
 */
function directoryChainProblem(
  start: string,
  below: string,
  uid: number,
): string | null {
  let dir = start;
  for (;;) {
    let stats: Stats;
    try {
      stats = statSync(dir);
    } catch (error) {
      return `${dir}, a directory above ${below}, cannot be inspected: ${message(error)}`;
    }
    const problem = statProblem(dir, stats, uid, "directory");
    if (problem !== null)
      return `${problem}, so ${below} beneath it is not read`;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Where a walk along a path stands: what is left of it and the resolved directory reached. */
interface LinkWalk {
  parts: string[];
  at: string;
  followed: number;
  /** The path may end in a missing component: the walk stops there. */
  absentEnds: boolean;
}

/** The non-empty components of a path. */
function componentsOf(path: string): string[] {
  return path.split(sep).filter((part) => part !== "");
}

/**
 * Why a symbolic link `path` passes through cannot be trusted, or `null`.
 * The path is walked as the kernel resolves it: each link is checked where
 * it lies (its owner, the directories above it, Git) and then followed.
 */
function linkProblem(
  path: string,
  uid: number,
  git?: string,
  absentEnds = false,
): string | null {
  const walk: LinkWalk = {
    parts: componentsOf(resolve(path)),
    at: sep,
    followed: 0,
    absentEnds,
  };
  while (walk.parts.length > 0) {
    const problem = stepProblem(walk, path, uid, git);
    if (problem !== null) return problem;
  }
  return null;
}

/** Takes the walk's next component, following it when it is a link; why that link cannot be trusted, or `null`. */
function stepProblem(
  walk: LinkWalk,
  path: string,
  uid: number,
  git?: string,
): string | null {
  const part = walk.parts.shift() as string;
  if (part === ".") return null;
  if (part === "..") {
    walk.at = dirname(walk.at);
    return null;
  }
  const next = join(walk.at, part);
  let stats: Stats;
  try {
    stats = lstatSync(next);
  } catch (error) {
    if (walk.absentEnds && code(error) === "ENOENT") {
      walk.parts = [];
      return null;
    }
    return `${next}, on the way to ${path}, cannot be inspected: ${message(error)}`;
  }
  if (!stats.isSymbolicLink()) {
    walk.at = next;
    return null;
  }
  walk.followed += 1;
  if (walk.followed > MAX_LINKS)
    return `${path} passes through more than ${MAX_LINKS} symbolic links`;
  return oneLinkProblem(next, walk.at, stats, uid, git) ?? follow(walk, next);
}

/** Puts the target of `link` at the front of the walk, or says why it cannot be read. */
function follow(walk: LinkWalk, link: string): string | null {
  let target: string;
  try {
    target = readlinkSync(link);
  } catch (error) {
    return `the symbolic link ${link} cannot be read: ${message(error)}`;
  }
  walk.parts.unshift(...componentsOf(target));
  if (isAbsolute(target)) walk.at = sep;
  return null;
}

/** Why the symbolic link `link`, lying in the resolved directory `dir`, cannot be trusted. */
function oneLinkProblem(
  link: string,
  dir: string,
  stats: Stats,
  uid: number,
  git?: string,
): string | null {
  if (stats.uid !== uid && stats.uid !== ROOT_UID)
    return `the symbolic link ${link} is owned by another user (uid ${stats.uid})`;
  const chain = directoryChainProblem(dir, link, uid);
  if (chain !== null) return chain;
  const tracked = hostLocalTrackingProblem(link, git);
  return tracked === null ? null : `the symbolic link ${link}: ${tracked}`;
}

/** Why `path` no longer resolves to `realPath` after the checks, or `null`. */
function resolvesElsewhere(path: string, realPath: string): string | null {
  let now: string;
  try {
    now = realpathSync(path);
  } catch (error) {
    return `${path} changed while it was read: ${message(error)}`;
  }
  return now === realPath ? null : `${path} was repointed while it was read`;
}

function statProblem(
  path: string,
  stats: Stats,
  uid: number,
  what: "file" | "directory",
): string | null {
  if (stats.uid !== uid && stats.uid !== ROOT_UID)
    return `the ${what} ${path} is owned by another user (uid ${stats.uid})`;
  if ((stats.mode & 0o022) !== 0)
    return `the ${what} ${path} is writable by its group or by everyone (mode ${(stats.mode & 0o7777).toString(8)})`;
  return null;
}

/**
 * Why Git tracks the file or cannot say, or `null` when it does not track it.
 * Every working tree the path lies in is asked, from the nearest outwards: an
 * outer repository can track a path inside a nested one, and a checkout of
 * the outer one rewrites it.
 */
function hostLocalTrackingProblem(
  realPath: string,
  git?: string,
): string | null {
  const program = git ?? Bun.which("git", { PATH: "/usr/bin:/bin" });
  if (program === null)
    return "Git could not be found in the system command directories";
  const env = gitEnvironment();
  let dir = dirname(realPath);
  for (;;) {
    const answer = askWorkingTree(program, env, dir, realPath);
    if (!("above" in answer)) return answer.problem;
    dir = answer.above;
  }
}

/** One working tree's answer: why it refuses, or the directory above its root to ask next. */
type TreeAnswer = { problem: string | null } | { above: string };

/** Asks the working tree `dir` lies in whether it tracks `realPath`. */
function askWorkingTree(
  program: string,
  env: Record<string, string>,
  dir: string,
  realPath: string,
): TreeAnswer {
  const listed = runGit(program, env, dir, [
    "ls-files",
    "--error-unmatch",
    "--",
    relative(dir, realPath),
  ]);
  if (listed.error === undefined && listed.status === 0)
    return {
      problem: `${realPath} is tracked by Git; a host's own declarations are never committed`,
    };
  if (notARepository(listed))
    return { problem: pastNoRepository(dir, realPath) };
  if (listed.error !== undefined || listed.status !== 1)
    return { problem: gitUnsure(realPath, listed) };
  const top = runGit(program, env, dir, ["rev-parse", "--show-toplevel"]);
  if (top.error !== undefined || top.status !== 0)
    return { problem: gitUnsure(realPath, top) };
  const root = top.stdout.trim();
  const above = dirname(root);
  return root === "" || above === root ? { problem: null } : { above };
}

/**
 * Why `realPath` is refused when Git finds no repository at `dir`, or `null`
 * when no `.git` entry lies at or above it. A `.git` entry Git could not open
 * (a nested repository whose link to its Git directory is broken, or one
 * beyond a filesystem boundary Git stops at) may hold an index that tracks
 * the path, so the check fails closed on it rather than reading past it.
 */
function pastNoRepository(dir: string, realPath: string): string | null {
  for (let at = dir; ; ) {
    const marker = join(at, ".git");
    try {
      lstatSync(marker);
      return `${marker} is a Git entry Git cannot open, so Git cannot say whether ${realPath} is committed`;
    } catch (error) {
      if (code(error) !== "ENOENT")
        return `${marker} cannot be inspected, so Git cannot say whether ${realPath} is committed`;
    }
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
}

/** The environment Git runs in: none of the caller's Git variables, which could point it at another repository, and messages in English. */
function gitEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("GIT_") && k !== "LANGUAGE")
      env[k] = v;
  env.LC_ALL = "C";
  return env;
}

function runGit(
  program: string,
  env: Record<string, string>,
  dir: string,
  args: string[],
): SpawnSyncReturns<string> {
  return spawnSync(program, ["--literal-pathspecs", "-C", dir, ...args], {
    encoding: "utf8",
    env,
    timeout: GIT_TIMEOUT_MS,
  });
}

/** Whether Git answered that `dir` lies in no repository. */
function notARepository(run: SpawnSyncReturns<string>): boolean {
  return (
    run.status === 128 &&
    /not a git repository|gitfile does not point to a valid repository/i.test(
      run.stderr ?? "",
    )
  );
}

/** Why Git's answer about `realPath` cannot be trusted. */
function gitUnsure(realPath: string, run: SpawnSyncReturns<string>): string {
  if (run.error !== undefined)
    return `Git could not be run to check that ${realPath} is not committed: ${run.error.message}`;
  const stderr = (run.stderr ?? "").trim();
  const status =
    run.status === null ? `signal ${run.signal}` : `exit ${run.status}`;
  return `Git could not say whether ${realPath} is committed (${status})${stderr === "" ? "" : `: ${stderr.split("\n")[0]}`}`;
}

function unsafe(reason: string): {
  ok: false;
  failure: { code: HostFileCode; reason: string };
} {
  return failed("host-file-unsafe", reason);
}

function unreadable(reason: string): {
  ok: false;
  failure: { code: HostFileCode; reason: string };
} {
  return failed("host-file-unreadable", reason);
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
