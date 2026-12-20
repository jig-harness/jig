/** Read a session snapshot and refresh retention without shell-specific touch. */
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { readFileSync, utimesSync } from "node:fs";
import { currentMs } from "../../../../../plugin/shared/time.ts";

export function main([path, ...extra]: string[]): number {
  if (!path || extra.length) {
    console.error("Usage: jig skill do-item read-session <sessionPath>");
    return 2;
  }
  try {
    const content = readFileSync(path, "utf8");
    try {
      const now = currentMs() / 1000;
      utimesSync(path, now, now);
    } catch (error) {
      swallow(
        error,
        "session retention refresh failed; the snapshot read remains valid",
      );
    }
    process.stdout.write(content);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
