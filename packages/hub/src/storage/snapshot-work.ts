import { scanWork, type viewerRead } from "./viewer-read.ts";

type ReadStorage = Parameters<Parameters<ReturnType<typeof viewerRead>>[1]>[0];

/** Fully project a kept snapshot from one SQLite read transaction. */
export function snapshotWork(read: ReturnType<typeof viewerRead>) {
  return async (
    repositoryIds: readonly string[],
    linkedRepositories: readonly string[],
    nowMs: number,
    maxRows: number,
    project: Parameters<typeof scanWork>[3],
    finish?: (storage: ReadStorage) => void | Promise<void>,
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
      if (total > maxRows) return false;
      await finish?.(storage);
      return true;
    });
}
