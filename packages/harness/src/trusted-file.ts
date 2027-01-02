// Scope: reading a file the harness trusts: the installation record, the
// release manifest and the harness binary. Such a file has an absolute path,
// is a regular file and not a link, belongs to this user or root, cannot be
// written by its group or others, and sits in no repository checkout and not
// in the directory the caller works in, so nothing a checkout holds can stand
// in for it. Every directory above it is this user's or root's too, and closed
// to the writes of others, as the launcher asks. The bytes are read through the file that was checked.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { foldersProblem } from "../../../plugin/runtime/standalone-harness-files.ts";
import { errorName, incompatible, ok, type Outcome } from "./refusal.ts";

/** Who asks, and from where. */
export interface Caller {
  readonly cwd: string;
  /** Set for a command that one of jig's own programs starts by its path: where it was started says nothing. */
  readonly isInternal?: true;
  /** The user's number; absent where files carry no owner (Windows). */
  readonly uid: number | undefined;
}

/** Whether `path` is `root` or below it. */
export function isWithin(root: string, path: string): boolean {
  const steps = relative(root, path);
  return !isAbsolute(steps) && steps !== ".." && !steps.startsWith(`..${sep}`);
}

/** Whether `dir` or a directory above it holds a repository's `.git`. */
function isInCheckout(dir: string): boolean {
  if (existsSync(join(dir, ".git"))) return true;
  const above = dirname(dir);
  return above !== dir && isInCheckout(above);
}

/** Why the place a trusted file would sit in cannot be trusted. */
export function placeProblem(dir: string, caller: Caller): string | undefined {
  const real = realpathSync.native(dir);
  if (!caller.isInternal && isWithin(realpathSync.native(caller.cwd), real))
    return "is inside the current working directory";
  return isInCheckout(real) ? "is inside a repository checkout" : undefined;
}

function fileProblem(stat: Stats, caller: Caller): string | undefined {
  if (!stat.isFile()) return "is not a regular file";
  if (caller.uid === undefined)
    return "has no verifiable ownership and write protection on this platform";
  if (stat.uid !== caller.uid && stat.uid !== 0)
    return "belongs to another user";
  return (stat.mode & 0o022) === 0
    ? undefined
    : "can be written by its group or others";
}

/** A link in the last place of the path is refused, and opening never waits on a pipe. */
const OPEN =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Runs `use` on the open file when it may be trusted; `what` names it in a refusal. */
export function withTrusted<T>(
  path: string,
  what: string,
  caller: Caller,
  use: (fd: number, stat: Stats) => T,
): Outcome<T> {
  if (!isAbsolute(path)) return incompatible(`${what} has no absolute path`);
  let fd: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink())
      return incompatible(`${what} is a symbolic link`);
    const place = placeProblem(dirname(path), caller);
    if (place !== undefined) return incompatible(`${what} ${place}`);
    const above = foldersProblem(dirname(path), caller.uid);
    if (above !== null) return incompatible(`${what} ${above}`);
    fd = openSync(path, OPEN);
    const stat = fstatSync(fd);
    const problem = fileProblem(stat, caller);
    return problem === undefined
      ? ok(use(fd, stat))
      : incompatible(`${what} ${problem}`);
  } catch (error) {
    return incompatible(`${what} cannot be read (${errorName(error)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** No record or manifest comes near this size. */
const DOCUMENT_BYTES = 1 << 20;

/** A trusted document's bytes. */
export function readTrusted(
  path: string,
  what: string,
  caller: Caller,
): Outcome<Buffer> {
  const read = withTrusted(path, what, caller, (fd, stat) =>
    stat.size > DOCUMENT_BYTES ? undefined : readFileSync(fd),
  );
  if (!read.ok) return read;
  return read.value === undefined
    ? incompatible(`${what} is larger than ${DOCUMENT_BYTES} bytes`)
    : ok(read.value);
}
