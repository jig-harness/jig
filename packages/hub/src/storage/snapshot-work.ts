import { scanWork, type viewerRead } from "./viewer-read.ts";
import type { WorkRepository } from "./work-repositories.ts";

/** Fully project a kept snapshot from one SQLite read transaction. */
export function snapshotWork(read: ReturnType<typeof viewerRead>) {
  return async (
    repositoryIds: readonly WorkRepository[],
    linkedRepositories: readonly WorkRepository[],
    nowMs: number,
    maxRows: number,
    project: Parameters<typeof scanWork>[3],
  ): Promise<boolean> =>
    read(nowMs, async (storage, turn) => {
      const { total } = await scanWork(
        storage,
        turn,
        [
          repositoryIds,
          maxRows,
          undefined,
          undefined,
          { linkedRepositories, rejectOverflow: true },
        ],
        project,
      );
      return total <= maxRows;
    });
}
