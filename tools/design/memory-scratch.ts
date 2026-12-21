import { accessSync, constants, statfsSync } from "node:fs";
import { swallow } from "../../plugin/shared/errors.ts";

/** Linux tmpfs, or nothing. For tests that prove no durability: their SQLite
 * commits then cost no disk flush, which on a CI disk is most of their time. */
export function memoryScratchRoot(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const root = "/dev/shm";
  try {
    accessSync(root, constants.W_OK | constants.X_OK);
    if (statfsSync(root).type === 0x01021994) return root; // TMPFS_MAGIC
  } catch (error) {
    swallow(error, "Linux tmpfs is unavailable for test scratch");
  }
  return undefined;
}
