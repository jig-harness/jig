/** A failed open can leave its checkout behind before a launch record exists.
 * Keep the request binding beside Git's per-worktree metadata. Removing the
 * worktree removes the binding too, even if a later checkout reuses its path. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attempt, failed, ok } from "../../../shared/outcome.ts";
import { gitDirOf } from "../../../shared/orca-workspace/hooks.ts";
import type { Context } from "../../../shared/orca-workspace/runner.ts";
import { worktreePathKey } from "../../../skills/drive-pr/scripts/lib/state/actor.ts";
import type { RemovedTree } from "./superseded-head.ts";

function binding(
  ctx: Context,
  path: string,
  branch: string,
  head: string,
  removed: RemovedTree,
) {
  const file = join(gitDirOf({ host: ctx }, path), `jig-rearm-request-${head}`);
  const value = JSON.stringify([
    removed.clone,
    removed.actor,
    removed.pr,
    removed.request,
    branch,
    head,
    worktreePathKey(path),
  ]);
  return { file, value };
}
export function sameReplacement(
  ctx: Context,
  path: string,
  branch: string,
  head: string,
  removed: RemovedTree,
): boolean {
  const { file, value } = binding(ctx, path, branch, head, removed);
  try {
    return readFileSync(file, "utf8") === value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Record only a newly created checkout. A concurrent attachment cannot
 * acquire this request's identity by winning the race with creation. */
export function replacementSetup(
  ctx: Context,
  branch: string,
  head: string,
  removed: RemovedTree,
) {
  const check = (path: string) =>
    attempt("unreadable", "the replacement binding", () =>
      sameReplacement(ctx, path, branch, head, removed),
    );
  return {
    recoverUnowned: check,
    onAttached(path: string, reattached: boolean) {
      if (reattached) {
        const match = check(path);
        if (!match.ok) return match;
        return match.value
          ? ok(undefined)
          : failed("refused", "another worktree holds the replacement branch");
      }
      return attempt("unwritable", "the replacement binding", () => {
        const { file, value } = binding(ctx, path, branch, head, removed);
        writeFileSync(file, value, { mode: 0o600, flag: "wx" });
      });
    },
  };
}
