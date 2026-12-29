import { accessSync, constants, statfsSync } from "node:fs";
import { swallow } from "../../plugin/shared/errors.ts";

/** What four test files side by side need: the largest was seen to write 59 MB. */
const NEEDED_BYTES = 512 * 1024 * 1024;

/** Linux tmpfs with room to spare, or nothing: a container's often holds 64 MB.
 * For tests that prove no durability: their SQLite commits then cost no disk
 * flush, which on a CI disk is most of their time. */
export function memoryScratchRoot(
  neededBytes = NEEDED_BYTES,
): string | undefined {
  if (process.platform !== "linux") return undefined;
  const root = "/dev/shm";
  try {
    accessSync(root, constants.W_OK | constants.X_OK);
    const { type, bavail, bsize } = statfsSync(root);
    const isTmpfs = type === 0x01021994; // TMPFS_MAGIC
    if (isTmpfs && bavail * bsize >= neededBytes) return root;
  } catch (error) {
    swallow(error, "Linux tmpfs is unavailable for test scratch");
  }
  return undefined;
}
