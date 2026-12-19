/**
 * Before a round task runs, the level-1 loop brings the pull request's base
 * and head branches into the workspace from `origin`, so a conflict round
 * finds the base commit the forge reported. The round task itself never
 * fetches: a dispatcher prepares its own workspace.
 */
import { git } from "../proc.ts";
import type { PrView } from "./forge.ts";

const FETCH_TIMEOUT_SEC = 300;

/** Fetch the pull request's base and head branches; git's complaint, or `null`. */
export async function fetchPr(
  workspace: string,
  view: PrView,
): Promise<string | null> {
  const refs = [view.baseBranch, view.branch].filter(
    (ref): ref is string => ref !== undefined && ref !== "",
  );
  const r = await git(["fetch", "--no-tags", "-q", "origin", ...refs], {
    cwd: workspace,
    timeoutSec: FETCH_TIMEOUT_SEC,
  });
  return r.code === 0 ? null : `git fetch: ${r.stderrTail.trim()}`;
}
