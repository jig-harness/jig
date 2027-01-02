import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";

export class HubInstallError extends Error {
  override name = "HubInstallError";
}

async function withFlock<T>(
  fd: number,
  run: (fd: number) => T | Promise<T>,
  busyMessage: string,
): Promise<T> {
  try {
    const lock = Bun.spawnSync(["flock", "--nonblock", "0"], {
      stdin: fd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    if (lock.exitCode !== 0) {
      const problem = lock.stderr.toString().trim();
      throw new HubInstallError(problem || busyMessage);
    }
    return await run(fd);
  } finally {
    closeSync(fd);
  }
}

/** Lock the directory itself so a stopped process cannot leave a stale lock. */
export async function locked<T>(
  dir: string,
  run: (fd: number) => T | Promise<T>,
): Promise<T> {
  const fd = openSync(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  return await withFlock(fd, run, `Another hub installer holds ${dir}`);
}

/** Remove only the directories this step reserves for incomplete work. */
export function removeStages(
  dir: string,
  prefix: ".jig-build-" | ".jig-copy-",
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (
      entry.isDirectory() &&
      entry.name.startsWith(prefix) &&
      /^[A-Za-z0-9]{6}$/.test(entry.name.slice(prefix.length))
    )
      rmSync(join(dir, entry.name), { recursive: true, force: true });
}

/** Hold one protected lock file for the whole privileged step. */
export async function lockedFile<T>(
  path: string,
  run: (fd: number) => T | Promise<T>,
  what = "Another hub installer is running",
): Promise<T> {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const dirStat = lstatSync(dir);
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (dirStat.mode & 0o022) !== 0
  )
    throw new HubInstallError(`${dir} must be a protected lock directory`);
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW,
    0o644,
  );
  const stat = fstatSync(fd);
  if (!stat.isFile() || (process.getuid?.() === 0 && stat.uid !== 0)) {
    closeSync(fd);
    throw new HubInstallError(`${path} is not a protected lock file`);
  }
  return await withFlock(fd, run, what);
}
