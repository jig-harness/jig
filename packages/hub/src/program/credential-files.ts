// Scope: the files that `renew-tokens` replaces: one program at a time, and
// each file whole.
import { Database, SQLiteError } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fail } from "./fields.ts";

/** Why a token was not renewed, in words that are safe to print. */
export class RenewalProblem extends Error {}
/** One that is expected to pass by itself. */
export class PassingProblem extends RenewalProblem {}

export function reasonOf(error: unknown): string {
  if (error instanceof RenewalProblem) return error.message;
  const { code } = Object(error) as { code?: unknown };
  return `The file cannot be replaced (${typeof code === "string" ? code : "defect"})`;
}

/** Where a file's renewal ends up, whichever way its directory is named. The
 * file itself is replaced, so a link there leads nowhere else. A `..` after a
 * linked directory leads elsewhere than it reads, so it is refused. */
export function destination(file: string): string {
  if (resolve(file) !== file) fail("Name a token file without . or ..");
  const directory = dirname(file);
  // A missing directory fails that file's own renewal.
  return join(
    existsSync(directory) ? realpathSync(directory) : directory,
    basename(file),
  );
}

/** One renewal of a file at a time, so that no slower one puts an older token
 * back. The lock ends with the process that holds it. */
export function takeTurn(file: string, waitMs: number): Disposable {
  // Whoever may read the lock could hold it.
  process.umask(0o077);
  const lock = new Database(`${file}.lock`, { create: true });
  try {
    lock.run(`PRAGMA busy_timeout = ${waitMs}`);
    lock.run("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY")
      throw new PassingProblem("Another renewal of this file does not end");
    throw error;
  }
  return { [Symbol.dispose]: () => lock.close() };
}

/** What was renamed in it stays so after a power loss. */
export function syncDirectory(path: string): void {
  const directory = openSync(path, "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/** Put the text in place whole: a reader sees the old token or the new one,
 * and so does the next start after a crash. The file gets the owner of its
 * directory, or the reader that is named. */
export function replace(file: string, text: string, reader?: number): void {
  const next = `${file}.next`;
  const directory = openSync(dirname(file), "r");
  try {
    const { uid, gid } = fstatSync(directory);
    rmSync(next, { force: true });
    const written = openSync(next, "wx", 0o600);
    try {
      writeFileSync(written, text);
      fchownSync(written, reader ?? uid, gid);
      fsyncSync(written);
    } finally {
      closeSync(written);
    }
    renameSync(next, file);
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
