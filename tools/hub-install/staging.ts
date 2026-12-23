import { closeSync, constants, openSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export class HubInstallError extends Error {
  override name = "HubInstallError";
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
  try {
    const lock = Bun.spawnSync(["flock", "--nonblock", "0"], {
      stdin: fd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    if (lock.exitCode !== 0) {
      const problem = lock.stderr.toString().trim();
      throw new HubInstallError(
        problem || `Another hub installer holds ${dir}`,
      );
    }
    return await run(fd);
  } finally {
    closeSync(fd);
  }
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
