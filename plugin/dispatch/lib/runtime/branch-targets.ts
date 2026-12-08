import { keyFromBranch } from "../../../skills/do-item/scripts/lib/tracker/keys.ts";
import { run } from "../../../shared/proc.ts";
import { followupBranch, isCommitOid } from "./followup-checkout.ts";
import type { JoinTargets } from "./port.ts";

/** What a branch names, with ancestry proof for a merged pull request's workspace. */
export async function branchTargets(
  branch: string,
  join: JoinTargets,
  path: string,
  signal?: AbortSignal,
) {
  if (branch === "") return { prs: [], items: [] };
  const key =
    join.keys === null
      ? null
      : keyFromBranch(branch, join.keys, join.branchPattern);
  const prs: number[] = [];
  for (const { number, head, merged } of join.pullRequests) {
    if (
      branch !== head &&
      (merged === undefined || branch !== followupBranch(number))
    )
      continue;
    if (merged !== undefined) {
      const commit =
        branch === followupBranch(number)
          ? (merged.mergeOid ?? merged.headOid)
          : merged.headOid;
      if (path === "" || !isCommitOid(commit)) continue;
      const ancestry = await run(
        ["git", "merge-base", "--is-ancestor", commit, "HEAD"],
        {
          cwd: path,
          timeoutSec: 2,
          env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (ancestry.code !== 0) continue;
    }
    prs.push(number);
  }
  return { prs, items: key === null ? [] : [key] };
}
