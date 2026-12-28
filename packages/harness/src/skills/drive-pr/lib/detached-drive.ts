import { closeSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { cutHistory, OUTPUT_VARIABLE } from "./detached-output.ts";
import { resolveStateDir } from "./state/store.ts";
import { isDigits } from "../../../../../../plugin/shared/drive/cli.ts";

/** How long an arm waits for the drive it started to hold the pull request. */
export function confirmSeconds(): number {
  const raw = process.env.DRIVE_PR_ARM_CONFIRM_SEC ?? "";
  const seconds = isDigits(raw) ? Number.parseInt(raw, 10) : 45;
  return Number.isSafeInteger(seconds) ? Math.min(seconds, 3600) : 45;
}

/**
 * Hand ownership to the driver. Its own stop controls and locks span its
 * lifetime. `from` is where its output starts in the `output` file.
 */
export async function startDetachedDrive(
  argv: string[],
  cwd: string,
  pr: string,
) {
  try {
    const stateDir = await resolveStateDir();
    mkdirSync(stateDir, { recursive: true });
    const output = join(stateDir, `drive-arm-${pr}.out`);
    cutHistory(output);
    const fd = openSync(output, "a", 0o600);
    // Keep the pickup's account and launch proof, while giving the drive its
    // own session and streams backed by a file in the clone's state directory.
    try {
      const from = fstatSync(fd).size;
      const child = Bun.spawn(argv, {
        cwd,
        env: { ...process.env, [OUTPUT_VARIABLE]: output },
        detached: true,
        stdin: "ignore",
        stdout: fd,
        stderr: fd,
      });
      child.unref();
      return { ok: true, child, output, from } as const;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason } as const;
  }
}
