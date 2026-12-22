import { Database } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { storageFailure } from "./connection.ts";
import { keepStatements } from "./statements.ts";
import {
  type LinkedItems,
  type WorkItem,
  workItemOperations,
} from "./work-items.ts";

/** Fully project a kept snapshot from one SQLite read transaction. A separate
 * connection lets other requests see later commits while these pages are
 * copied. Yield between slices without changing the state of this read. */
export function snapshotWork(databasePath: string) {
  return async (
    repositoryIds: readonly string[],
    linkedRepositories: readonly string[],
    nowMs: number,
    maxRows: number,
    project: (
      items: readonly WorkItem[],
      links: ReadonlyMap<string, LinkedItems> | undefined,
    ) => void,
  ): Promise<boolean> => {
    try {
      using reader = new Database(databasePath, {
        readonly: true,
        strict: true,
        safeIntegers: true,
      });
      keepStatements(reader);
      reader.run("BEGIN");
      // Establish the SQLite snapshot before yielding to a writer.
      reader
        .query("SELECT generation FROM instance_root WHERE singleton=1")
        .get();
      await setImmediate();
      const read = workItemOperations(drizzle(reader), () => nowMs);
      const found = read.prepareWorkItems(
        repositoryIds,
        maxRows,
        undefined,
        undefined,
        {
          linkedRepositories,
          rejectOverflow: true,
        },
      );
      if (found.fields.total > maxRows) return false;
      await setImmediate();
      const managed = found.publications();
      await setImmediate();
      const links = found.links(managed);
      for (let start = 0; start < found.count; start += 128) {
        await setImmediate();
        project(found.items(start, start + 128, managed), links);
      }
      return true;
    } catch (error) {
      throw storageFailure(error);
    }
  };
}
