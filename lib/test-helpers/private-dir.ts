/**
 * A temporary directory the host-local file reader trusts
 * (`packages/harness/src/shared/host-local-file.ts`): every directory from it up to the
 * filesystem root is owned by the test's user or `root` and writable by no
 * one else. The system temporary directory on Linux is `/tmp`, which everyone
 * may write, so the directory is made under the first candidate whose chain
 * qualifies: the system temporary directory (a per-user one on macOS), then
 * the home directory. `null` on Windows, or where neither qualifies.
 */
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

function trusted(dir: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  let at = realpathSync(dir);
  for (;;) {
    const s = statSync(at);
    if ((s.uid !== uid && s.uid !== 0) || (s.mode & 0o022) !== 0) return false;
    const parent = dirname(at);
    if (parent === at) return true;
    at = parent;
  }
}

/** A new private directory, or `null` where none can be made. */
export function privateTempDir(prefix: string): string | null {
  if (process.platform === "win32") return null;
  for (const base of [tmpdir(), homedir()])
    if (trusted(base)) return realpathSync(mkdtempSync(join(base, prefix)));
  return null;
}
