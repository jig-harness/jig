// Scope: the files `bun install` shares with bun's global cache. On Linux the
// installer hardlinks each package file from the cache into every worktree's
// node_modules (macOS clones them, so there is nothing shared to protect), so
// one in-place write to an installed file changes that file in the cache and
// in every other worktree on the machine. This
// script is the `postinstall` of the repository's and the website's
// `package.json`, so it runs after each install whose lifecycle scripts are
// enabled (an install with them off, as CI's, skips it) and removes the
// write permission from every installed file that shares its inode with
// another path (link count above one): an in-place write is then refused,
// while a write that replaces the file (`sed -i`, `mv`) only changes this
// worktree's directory entry. A file with a link count of one is private (a
// copying install, a `bun patch` copy) and stays as it is, so a declared
// patch can be edited. Nothing is done on Windows, where a read-only file
// cannot be deleted and the next install would fail.
//
// An entry that cannot be read or changed is reported with its error code and
// makes the install fail. Reporting success would claim that shared files are
// protected when they are not. Exit 0 when there is no node_modules.
import { chmodSync, existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WRITE_BITS = 0o222;

export interface Skipped {
  path: string;
  /** The error code (`EACCES`, `ENOENT`, ...), or `unknown`. */
  code: string;
  /** A directory that could not be listed, or a file whose mode was refused. */
  action: "read-directory" | "chmod-file";
}

export interface ProtectResult {
  /** Shared files made read-only. */
  protectedFiles: number;
  /** Entries that could not be read or changed. */
  skipped: Skipped[];
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/** Make every shared regular file under `dir` read-only, without following symlinks. */
export function protectInstalledDependencies(dir: string): ProtectResult {
  const result: ProtectResult = { protectedFiles: 0, skipped: [] };
  if (!existsSync(dir)) return result;
  const pending = [dir];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    try {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const full = join(path, entry.name);
        if (entry.isDirectory()) pending.push(full);
        else if (entry.isFile()) protectFile(full, result);
      }
    } catch (error) {
      result.skipped.push({
        path,
        code: errorCode(error),
        action: "read-directory",
      });
    }
  }
  return result;
}

function protectFile(file: string, result: ProtectResult): void {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink <= 1 || (stat.mode & WRITE_BITS) === 0)
      return;
    chmodSync(file, stat.mode & 0o7777 & ~WRITE_BITS);
    result.protectedFiles += 1;
  } catch (error) {
    result.skipped.push({
      path: file,
      code: errorCode(error),
      action: "chmod-file",
    });
  }
}

const REPORTED_SKIPS = 3;

function describeSkipped(skipped: Skipped[]): string[] {
  const lines = skipped
    .slice(0, REPORTED_SKIPS)
    .map(({ path, code, action }) =>
      action === "read-directory"
        ? `  could not read directory ${path} (${code})`
        : `  could not make ${path} read-only (${code})`,
    );
  if (skipped.length > REPORTED_SKIPS)
    lines.push(`  and ${skipped.length - REPORTED_SKIPS} more`);
  return lines;
}

if (import.meta.main && process.platform !== "win32") {
  const result = protectInstalledDependencies(
    join(process.argv[2] ?? process.cwd(), "node_modules"),
  );
  if (result.protectedFiles > 0)
    console.log(
      `protect-installed-dependencies: ${result.protectedFiles} files shared with the install cache made read-only`,
    );
  if (result.skipped.length > 0)
    console.error(
      [
        `protect-installed-dependencies: skipped ${result.skipped.length} entries:`,
        ...describeSkipped(result.skipped),
      ].join("\n"),
    );
  if (result.skipped.length > 0) process.exitCode = 2;
}
