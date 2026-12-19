/** The completed-launch reservations the process runtime records for a checkout it opens. */
import { resolve } from "node:path";
import { attempt, type Outcome } from "../../../shared/outcome.ts";
import { isLaunchRecord } from "../launches.ts";
import { stateDb } from "../state.ts";

/**
 * Retire the completed-launch evidence for a process-owned checkout that has
 * been removed: it cannot describe a checkout that no longer exists.
 */
export function retireProcessWorktreeCompletions(
  path: string,
  repository: string,
): Outcome<void> {
  return attempt(
    "completion-retire",
    "the removed process worktree's completion evidence cannot be retired",
    () => {
      const db = stateDb();
      const rows = db
        .query("SELECT id, record FROM process_worktree_completions")
        .all() as { id: string; record: string }[];
      const remove = db.query(
        "DELETE FROM process_worktree_completions WHERE id = ?",
      );
      for (const row of rows) {
        const record: unknown = JSON.parse(row.record);
        if (
          !isLaunchRecord(record) ||
          record.workspace === null ||
          resolve(record.repoPath) !== resolve(repository) ||
          resolve(record.workspace.path) !== resolve(path)
        )
          continue;
        remove.run(row.id);
      }
    },
  );
}
