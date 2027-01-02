/**
 * The files the standalone harness is started from (its installation record,
 * its release manifest and its binary), read failing closed. Each is used
 * only when its path is absolute, its last component is no symbolic link, it
 * is a regular file of this user's or the administrator's that nobody else
 * may write, every directory above it belongs to this user or the
 * administrator and cannot be written by its group or others, and it lies
 * outside every checkout and outside the working directory, where a branch
 * or a cloned repository could have put it.
 *
 * The checks and the bytes come from one open file, so a file swapped for
 * another during the read is never half checked. The directories above it
 * are checked too, so another user cannot put another file in its place
 * between the check and the execution. The installer keeps the harness's
 * own directory private to this user; the ones above it are checked here.
 *
 * Windows keeps ownership in access-control lists, which are not read here:
 * the owner and the mode are not checked there, the other rules are.
 */
import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { failed, ok, type Outcome } from "../shared/outcome.ts";

/** A record or a manifest is a few kilobytes; a larger file is not one. */
const MAX_TEXT_BYTES = 1024 * 1024;
/** The administrative user, whose files are trusted with this user's own. */
const ROOT_UID = 0;

type Trusted<T> = Outcome<T, "untrusted">;

const refused = (reason: string, cause?: unknown): Trusted<never> =>
  failed("untrusted", reason, cause);

/** Whether `path` is `directory` or lies below it. */
function isBelow(path: string, directory: string): boolean {
  const from = relative(directory, path);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/** The nearest directory above `path` that holds a checkout, or `null`. */
function checkoutAbove(path: string): string | null {
  for (let at = dirname(path); ; at = dirname(at)) {
    const marker = lstatSync(join(at, ".git"), { throwIfNoEntry: false });
    if (marker !== undefined) return at;
    if (dirname(at) === at) return null;
  }
}

/**
 * Why a file at `path` may not be used for where it lies, or `null`. A
 * directory above it may be a symbolic link (the system's temporary directory
 * is one on macOS), so both the path as written and the one it resolves to
 * are held to the rules. `cwd` is null for a program that a service manager
 * starts: its working directory was chosen by nobody, and is often the home.
 */
function placeProblem(path: string, cwd: string | null): string | null {
  const real = realpathSync(path);
  for (const at of [resolve(path), real]) {
    const checkout = checkoutAbove(at);
    if (checkout !== null)
      return `lies in the checkout ${checkout}, which a branch can change`;
    if (
      cwd !== null &&
      (isBelow(at, resolve(cwd)) || isBelow(at, realpathSync(cwd)))
    )
      return "lies in the working directory, which a cloned repository can fill; start from another folder";
  }
  return null;
}

/** Why `at` is not a folder this user or the administrator keeps, or its facts. */
function folderOf(
  at: string,
  uid: number,
): { at: string; mode: number } | string {
  const stat = lstatSync(at);
  if (stat.isSymbolicLink())
    return `has a folder that is a symbolic link: ${at}`;
  if (!stat.isDirectory()) return `has a folder that is not a directory: ${at}`;
  return stat.uid !== uid && stat.uid !== ROOT_UID
    ? `has a folder that belongs to another user: ${at}`
    : { at, mode: stat.mode };
}

/** Why `directory` or one above it may not hold a trusted file, or `null`. The installed `jig` asks the same. */
export function foldersProblem(
  directory: string,
  uid: number | undefined,
): string | null {
  if (uid === undefined) return null;
  let at = realpathSync(directory);
  for (;;) {
    const folder = folderOf(at, uid);
    if (typeof folder === "string") return folder;
    // A folder another user can write is one that can rename or refill what
    // lies below it, unless its sticky bit protects the entries inside it.
    if ((folder.mode & 0o022) !== 0 && (folder.mode & 0o1000) === 0)
      return `has a folder that can be written by its group or by everyone (mode ${(folder.mode & 0o7777).toString(8)}, which \`chmod go-w\` closes): ${folder.at}`;
    const parent = dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

/** Why the open file itself may not be used, or `null`. */
function fileProblem(stats: Stats): string | null {
  if (!stats.isFile()) return "is not a regular file";
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  if (uid === undefined)
    return "has no verifiable ownership and write protection on this platform";
  if (stats.uid !== uid && stats.uid !== ROOT_UID)
    return `belongs to another user (uid ${stats.uid})`;
  return (stats.mode & 0o022) === 0
    ? null
    : `can be written by its group or by everyone (mode ${(stats.mode & 0o777).toString(8)})`;
}

/** The file opened without following a link in its last component. */
function openFile(path: string): number {
  return openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
}

/** `use` on the open trusted file, or why `what` at `path` is not used. */
function withTrusted<T>(
  what: string,
  path: string,
  cwd: string | null,
  use: (fd: number) => Trusted<T>,
): Trusted<T> {
  if (!isAbsolute(path))
    return refused(`the path of ${what} is not absolute: ${path}`);
  const named = `${what} ${path}`;
  let fd: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink())
      return refused(`${named} is a symbolic link`);
    const misplaced = placeProblem(path, cwd);
    if (misplaced !== null) return refused(`${named} ${misplaced}`);
    const above = foldersProblem(dirname(path), process.getuid?.());
    if (above !== null) return refused(`${named} ${above}`);
    fd = openFile(path);
    const problem = fileProblem(fstatSync(fd));
    return problem === null ? use(fd) : refused(`${named} ${problem}`);
  } catch (error) {
    return unreadable(named, error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * An operating system error's code (`ENOENT`), or the error's kind; never its
 * message, which may quote what was read.
 */
export function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const { code } = error as NodeJS.ErrnoException;
  return typeof code === "string" ? code : error.name;
}

/** The refusal of a file the platform would not read. */
function unreadable(named: string, error: unknown): Trusted<never> {
  const name = errorName(error);
  return name === "ENOENT"
    ? refused(`${named} does not exist`, error)
    : refused(`${named} cannot be read (${name})`, error);
}

/** A finished hash as the records and the protocol write a digest. */
const digestOf = (hash: Hash): string => `sha256:${hash.digest("hex")}`;

/** The SHA-256 digest of the trusted file at `path`, read a chunk at a time. */
export function trustedDigest(
  what: string,
  path: string,
  cwd: string | null,
): Trusted<string> {
  return withTrusted(what, path, cwd, (fd) => {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(MAX_TEXT_BYTES);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) return ok(digestOf(hash));
      hash.update(chunk.subarray(0, read));
    }
  });
}

/** The UTF-8 text of the trusted file at `path` and the digest of its exact bytes. */
export function trustedText(
  what: string,
  path: string,
  cwd: string | null,
): Trusted<{ text: string; digest: string }> {
  return withTrusted(what, path, cwd, (fd) => {
    // One byte past the limit is asked for, so a longer file shows as one.
    const buffer = Buffer.allocUnsafe(MAX_TEXT_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0; length += read)
      read = readSync(fd, buffer, length, buffer.length - length, null);
    if (length > MAX_TEXT_BYTES)
      return refused(`${what} ${path} is larger than ${MAX_TEXT_BYTES} bytes`);
    const bytes = buffer.subarray(0, length);
    return ok({
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
      digest: digestOf(createHash("sha256").update(bytes)),
    });
  });
}
