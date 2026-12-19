// Scope: the places a work order names. Each is relative to the attempt's
// own directory, stays below it and goes through no link, so an order or an
// agent can never make the harness read or write somewhere else.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { isWithin } from "./trusted-file.ts";

const RELATIVE = /^(?!.*\.\.)[A-Za-z0-9._-][A-Za-z0-9._/-]{0,255}$/;

const misplaced = (what: string, problem: string): Refusal =>
  refuse("invalid-request", `${what} ${problem}`);

/** `named` below `root`, a real path, when every step of it is there and none is a link. */
export function pathBelow(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  const path = join(root, named);
  if (!RELATIVE.test(named) || path === root || !isWithin(root, path))
    return misplaced(what, "does not stay below its directory");
  try {
    return realpathSync.native(path) === path.replace(/[/\\]$/, "")
      ? ok(path)
      : misplaced(what, "goes through a link");
  } catch (error) {
    return misplaced(what, `cannot be read (${errorName(error)})`);
  }
}

export function directoryBelow(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  const path = pathBelow(root, named, what);
  if (!path.ok) return path;
  return lstatSync(path.value).isDirectory()
    ? path
    : misplaced(what, "is not a directory");
}

/** Whether the part of `path` that is already there goes through no link. */
function isStraight(path: string): boolean {
  return existsSync(path)
    ? realpathSync.native(path) === path.replace(/[/\\]$/, "")
    : isStraight(dirname(path));
}

/** The order's output directory, made when it is not there; whatever an earlier attempt left in it refuses the order. */
export function emptyDirectoryBelow(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  if (!RELATIVE.test(named))
    return misplaced(what, "does not stay below its directory");
  try {
    if (!isStraight(join(root, named)))
      return misplaced(what, "goes through a link");
    mkdirSync(join(root, named), { recursive: true, mode: 0o700 });
  } catch (error) {
    return misplaced(what, `cannot be made (${errorName(error)})`);
  }
  const path = directoryBelow(root, named, what);
  if (!path.ok) return path;
  return readdirSync(path.value).length === 0
    ? path
    : misplaced(what, "is not empty");
}

export interface FileRules {
  readonly most: number;
  /** No one may be able to write the file. */
  readonly isReadOnly?: boolean;
}

/** The bytes of a regular file below `root`, read through the file that was checked. */
export function fileBelow(
  root: string,
  named: string,
  what: string,
  rules: FileRules,
): Outcome<Buffer> {
  const path = pathBelow(root, named, what);
  if (!path.ok) return path;
  let fd: number | undefined;
  try {
    fd = openSync(
      path.value,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      return misplaced(what, "is not a regular file of its own");
    if (rules.isReadOnly === true && (stat.mode & 0o222) !== 0)
      return misplaced(what, "is not read-only");
    const tooLarge = () =>
      misplaced(what, `is larger than ${rules.most} bytes`);
    if (stat.size > rules.most) return tooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= rules.most) {
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, rules.most + 1 - size),
      );
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) return ok(Buffer.concat(chunks, size));
      chunks.push(chunk.subarray(0, count));
      size += count;
    }
    return tooLarge();
  } catch (error) {
    return misplaced(what, `cannot be read (${errorName(error)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether one of the two directories holds the other. */
export const overlaps = (a: string, b: string): boolean =>
  isWithin(a, b) || isWithin(b, a);
