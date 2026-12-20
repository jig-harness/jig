// Scope: the places a work order names. Each is relative to the attempt's
// own directory, stays below it and goes through no link, so an order or an
// agent can never make the harness read or write somewhere else. Every
// component is walked from one open directory to the next, without following
// a link at any step, so a concurrent change of an intermediate directory
// cannot redirect a read; a platform without that walk refuses.
import {
  chmodSync,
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
  renameSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { now } from "./time.ts";
import { isWithin } from "./trusted-file.ts";

const below = (directory: Buffer, name: Buffer | string): Buffer =>
  Buffer.concat([directory, Buffer.from("/"), Buffer.from(name)]);

/** Does `act`, and returns `otherwise` when it fails with one of `codes`. */
function unless<T>(codes: readonly string[], otherwise: T, act: () => T): T {
  try {
    return act();
  } catch (error) {
    if (codes.includes(errorName(error))) return otherwise;
    throw error;
  }
}

/** What another process that removes the same directory makes a call fail with. */
const GONE = ["ENOENT"];
const FILLED = ["ENOTEMPTY", "EEXIST"];

/** Removes an empty directory; false when something is in it. */
const removedEmpty = (dir: Buffer): boolean =>
  unless(FILLED, false, () =>
    unless(GONE, true, () => {
      rmdirSync(dir);
      return true;
    }),
  );

/** Gives short names in `top` that nothing there has yet, and that no other process gives. */
function freeNamesIn(top: Buffer): () => Buffer {
  let given = 0;
  return () => {
    for (;;) {
      given += 1;
      const path = below(top, `.${process.pid}.${given}`);
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return path;
    }
  };
}

/** Removes the entry at `path`, or returns the path of the directory that is left to empty. */
function removedEntry(
  path: Buffer,
  isAtTop: boolean,
  freeName: () => Buffer,
): Buffer | undefined {
  if (!lstatSync(path).isDirectory()) {
    unlinkSync(path);
    return undefined;
  }
  if (removedEmpty(path)) return undefined;
  if (isAtTop) return path;
  // Moving a directory changes its `..`, which needs the right to write in it.
  chmodSync(path, 0o700);
  const moved = freeName();
  renameSync(path, moved);
  return moved;
}

/** Empties `top`, as far as `untilMs` allows; false when that was not far enough. */
function emptied(top: Buffer, untilMs: number): boolean {
  const freeName = freeNamesIn(top);
  const waiting = [top];
  for (let dir = waiting.pop(); dir !== undefined; dir = waiting.pop()) {
    const at = dir;
    // As bytes, since a name an agent chose need not be text.
    const names = unless<Buffer[]>(GONE, [], () => {
      chmodSync(at, 0o700);
      return readdirSync(at, { encoding: "buffer" });
    });
    for (const name of names) {
      if (now() > untilMs) return false;
      const left = unless(GONE, undefined, () =>
        removedEntry(below(at, name), at === top, freeName),
      );
      if (left !== undefined) waiting.push(left);
    }
    if (at !== top && !removedEmpty(at)) waiting.push(at);
  }
  return true;
}

/**
 * Removes a directory an agent wrote in. Returns false when `untilMs` passed
 * first, which keeps what was removed so far, and throws when something stays.
 * The agent may have taken the access away, or nested directories until their
 * path is too long to use. So each directory found inside is moved to the top,
 * where its path is short, and emptied there. No agent may still write in it;
 * another process that removes it at the same time does no harm.
 */
export function removeWritten(directory: string, untilMs = Infinity): boolean {
  const top = Buffer.from(directory);
  const found = lstatSync(top, { throwIfNoEntry: false });
  if (found === undefined) return true;
  // A link is removed, and what it leads to is left alone.
  if (!found.isDirectory()) {
    unlinkSync(top);
    return true;
  }
  while (!removedEmpty(top)) if (!emptied(top, untilMs)) return false;
  return true;
}

/** Removes a directory owned by a finished attempt, and says so when it stays. */
export function removeAttemptDirectory(directory: string): void {
  try {
    removeWritten(directory);
  } catch (error) {
    console.error(`jig: ${directory} was not removed (${errorName(error)})`);
  }
}

const RELATIVE = /^(?!.*\.\.)[A-Za-z0-9._-][A-Za-z0-9._/-]{0,255}$/;

/** The system interface that opens one path relative to an open directory. */
const FD_ROOT = process.platform === "linux" ? "/proc/self/fd" : undefined;

const READ =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const misplaced = (what: string, problem: string): Refusal =>
  refuse("invalid-request", `${what} ${problem}`);

const unreadable = (what: string, problem: string): Refusal =>
  refuse(
    "dependency-unavailable",
    `${what} cannot be read through a verified directory-relative walk on this platform (${problem})`,
  );

function at(fd: number, name: string): string {
  return `${FD_ROOT ?? ""}/${fd}/${name}`;
}

/** Why a path cannot be opened, in the words the caller reads. */
function openProblem(what: string, error: unknown): Refusal {
  const name = errorName(error);
  return name === "ELOOP"
    ? misplaced(what, "goes through a link")
    : misplaced(what, `cannot be read (${name})`);
}

/** The joined path and the part of it below `root`, when it stays below it. */
function location(
  root: string,
  named: string,
  what: string,
): Outcome<{ readonly path: string; readonly from: string }> {
  const path = join(root, named);
  if (!RELATIVE.test(named) || path === root || !isWithin(root, path))
    return misplaced(what, "does not stay below its directory");
  const from = relative(root, path);
  if (
    from === "" ||
    from === ".." ||
    from.startsWith(`..${sep}`) ||
    isAbsolute(from)
  )
    return misplaced(what, "does not stay below its directory");
  return ok({ path, from });
}

interface Opened {
  readonly fd: number;
  readonly stat: Stats;
}

interface Walked extends Opened {
  readonly path: string;
}

/** Makes `entry` when it is not there and opens it. */
function makeAt(entry: string, what: string): Outcome<number> {
  try {
    mkdirSync(entry, { mode: 0o700 });
    return ok(openSync(entry, READ));
  } catch (error) {
    return misplaced(what, `cannot be made (${errorName(error)})`);
  }
}

/** One step of the walk from the open directory `fd` into `part`. */
function step(
  fd: number,
  part: string,
  what: string,
  create: boolean,
): Outcome<Opened> {
  const entry = at(fd, part);
  let opened: number | undefined;
  try {
    opened = openSync(entry, READ);
  } catch (error) {
    if (!create || errorName(error) !== "ENOENT")
      return openProblem(what, error);
  }
  if (opened === undefined) {
    const made = makeAt(entry, what);
    if (!made.ok) return made;
    opened = made.value;
  }
  try {
    return ok({ fd: opened, stat: fstatSync(opened) });
  } catch (error) {
    closeSync(opened);
    return misplaced(what, `cannot be read (${errorName(error)})`);
  }
}

/** Walks `named` below `root` one component at a time, following no link at any step. */
function walk(
  root: string,
  named: string,
  what: string,
  create: boolean,
): Outcome<Walked> {
  const where = location(root, named, what);
  if (!where.ok) return where;
  if (FD_ROOT === undefined)
    return unreadable(what, "no directory-relative reader");
  let fd: number;
  try {
    fd = openSync(root, READ);
  } catch (error) {
    return openProblem(what, error);
  }
  const parts = where.value.from.split(sep);
  for (const [index, part] of parts.entries()) {
    const next = step(fd, part, what, create);
    closeSync(fd);
    if (!next.ok) return next;
    if (index === parts.length - 1)
      return ok({
        fd: next.value.fd,
        stat: next.value.stat,
        path: where.value.path,
      });
    if (!next.value.stat.isDirectory()) {
      closeSync(next.value.fd);
      return misplaced(what, "is not a directory");
    }
    fd = next.value.fd;
  }
  closeSync(fd);
  return misplaced(what, "does not stay below its directory");
}

/** `named` below `root`, a real path, when every step of it is there and none is a link. */
export function pathBelow(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  const where = location(root, named, what);
  if (!where.ok) return where;
  if (FD_ROOT === undefined) {
    try {
      return realpathSync.native(where.value.path) ===
        where.value.path.replace(/[/\\]$/, "")
        ? ok(where.value.path)
        : misplaced(what, "goes through a link");
    } catch (error) {
      return misplaced(what, `cannot be read (${errorName(error)})`);
    }
  }
  const opened = walk(root, named, what, false);
  if (!opened.ok) return opened;
  closeSync(opened.value.fd);
  return ok(opened.value.path);
}

export function directoryBelow(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  const where = location(root, named, what);
  if (!where.ok) return where;
  if (FD_ROOT === undefined) {
    const checked = pathBelow(root, named, what);
    if (!checked.ok) return checked;
    return lstatSync(checked.value).isDirectory()
      ? checked
      : misplaced(what, "is not a directory");
  }
  const opened = walk(root, named, what, false);
  if (!opened.ok) return opened;
  closeSync(opened.value.fd);
  return opened.value.stat.isDirectory()
    ? ok(opened.value.path)
    : misplaced(what, "is not a directory");
}

/** Whether the part of `path` that is already there goes through no link. */
function isStraight(path: string): boolean {
  return existsSync(path)
    ? realpathSync.native(path) === path.replace(/[/\\]$/, "")
    : isStraight(dirname(path));
}

/** Makes `named` below `root` where the directory walk is not available. */
function makePlainDirectory(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  const path = join(root, named);
  try {
    if (!isStraight(path)) return misplaced(what, "goes through a link");
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    return misplaced(what, `cannot be made (${errorName(error)})`);
  }
  const checked = directoryBelow(root, named, what);
  if (!checked.ok) return checked;
  return readdirSync(checked.value).length === 0
    ? checked
    : misplaced(what, "is not empty");
}

/** The order's output directory, made when it is not there; whatever an earlier attempt left in it refuses the order. */
export function emptyDirectoryBelow(
  root: string,
  named: string,
  what: string,
): Outcome<string> {
  const where = location(root, named, what);
  if (!where.ok) return where;
  if (FD_ROOT === undefined) return makePlainDirectory(root, named, what);
  const walked = walk(root, named, what, true);
  if (!walked.ok) return walked;
  const { fd, path } = walked.value;
  let entries: string[];
  try {
    entries = readdirSync(at(fd, "."));
  } catch (error) {
    closeSync(fd);
    return misplaced(what, `cannot be read (${errorName(error)})`);
  }
  closeSync(fd);
  return entries.length === 0 ? ok(path) : misplaced(what, "is not empty");
}

export interface FileRules {
  readonly most: number;
  /** No one may be able to write the file. */
  readonly isReadOnly?: boolean;
}

/** The bytes of a regular file below `root`, read through the directory handles that were checked. */
export function fileBelow(
  root: string,
  named: string,
  what: string,
  rules: FileRules,
): Outcome<Buffer> {
  const walked = walk(root, named, what, false);
  if (!walked.ok) return walked;
  const { fd, stat } = walked.value;
  try {
    return readEntry(fd, stat, what, rules);
  } finally {
    closeSync(fd);
  }
}

/** The bytes of an opened regular file, or why it may not be read. */
function readEntry(
  fd: number,
  stat: Stats,
  what: string,
  rules: FileRules,
): Outcome<Buffer> {
  if (!stat.isFile() || stat.nlink !== 1)
    return misplaced(what, "is not a regular file of its own");
  if (rules.isReadOnly === true && (stat.mode & 0o222) !== 0)
    return misplaced(what, "is not read-only");
  if (stat.size > rules.most)
    return misplaced(what, `is larger than ${rules.most} bytes`);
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
  return misplaced(what, `is larger than ${rules.most} bytes`);
}

/** Whether one of the two directories holds the other. */
export const overlaps = (a: string, b: string): boolean =>
  isWithin(a, b) || isWithin(b, a);
