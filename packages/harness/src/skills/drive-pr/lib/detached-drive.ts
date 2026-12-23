import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "./state/store.ts";

/** Hand ownership to the driver. Its own stop controls and locks span its lifetime. */
export async function startDetachedDrive(
  argv: string[],
  cwd: string,
  pr: string,
) {
  try {
    const stateDir = await resolveStateDir();
    mkdirSync(stateDir, { recursive: true });
    const output = join(stateDir, `drive-arm-${pr}.out`);
    const fd = openSync(output, "a", 0o600);
    // Keep the pickup's account and launch proof, while giving the drive its
    // own session and streams backed by a file in the clone's state directory.
    try {
      const child = Bun.spawn(argv, {
        cwd,
        detached: true,
        stdin: "ignore",
        stdout: fd,
        stderr: fd,
      });
      child.unref();
      return { ok: true, child, output } as const;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason } as const;
  }
}
