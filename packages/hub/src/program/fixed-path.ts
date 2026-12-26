// Scope: writes of an account with more rights than the reader of the file. The
// reader owns the last directory only, so nobody but root and this account can
// change where the path leads. It is looked at again at each write.
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { RenewalProblem, replace } from "./credential-files.ts";

const OTHERS_WRITE = 0o022;
/** In such a directory only the owner of an entry moves it. */
const STICKY = 0o1000;

const isTrusted = ({ uid }: Stats) => uid === 0 || uid === process.geteuid?.();

/** Refuse a file whose directory somebody else could exchange. */
export function assertFixedPath(file: string): void {
  const directory = dirname(file);
  if (realpathSync(directory) !== directory)
    throw new RenewalProblem(`Name ${directory} without links`);
  if ((statSync(directory).mode & OTHERS_WRITE) !== 0)
    throw new RenewalProblem(`Others may write to ${directory}`);
  for (
    let child = directory;
    child !== dirname(child);
    child = dirname(child)
  ) {
    const parent = lstatSync(dirname(child));
    const isShared = (parent.mode & OTHERS_WRITE) !== 0;
    const isKept = (parent.mode & STICKY) !== 0 && isTrusted(lstatSync(child));
    if (!isTrusted(parent) || (isShared && !isKept))
      throw new RenewalProblem(
        `Others may change the way to ${directory}: ${dirname(child)} must be root's, and writable by no other account`,
      );
  }
}

export function replaceFixed(file: string, text: string): void {
  assertFixedPath(file);
  replace(file, text);
}

/** Take the file away, and what a write that was cut short left of it. */
export function removeFixed(file: string): void {
  assertFixedPath(file);
  for (const name of [file, `${file}.next`]) rmSync(name, { force: true });
  const directory = openSync(dirname(file), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
