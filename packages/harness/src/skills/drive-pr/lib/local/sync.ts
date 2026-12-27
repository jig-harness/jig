/**
 * Before a round task runs, the level-1 loop brings the pull request's base
 * branch into the workspace from its configured remote, so a conflict round
 * finds the base commit the forge reported. The round task itself never
 * fetches: a dispatcher prepares its own workspace.
 */
import { remoteName } from "../../../../../../../plugin/shared/consumer.ts";
import { git } from "../../../../../../../plugin/shared/drive/proc.ts";
import type { PrView } from "./forge.ts";

const FETCH_TIMEOUT_SEC = 300;

/** Fetch the pull request's base branch; git's complaint, or `null`. */
export async function fetchPr(
  workspace: string,
  view: PrView,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!view.baseBranch) return "the forge did not name the base branch";
  const r = await git(
    [
      "fetch",
      "--no-tags",
      "-q",
      remoteName(workspace),
      `refs/heads/${view.baseBranch}`,
    ],
    {
      cwd: workspace,
      timeoutSec: FETCH_TIMEOUT_SEC,
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return r.code === 0 ? null : `git fetch: ${r.stderrTail.trim()}`;
}
