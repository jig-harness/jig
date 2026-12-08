import { keyFromBranch } from "../../../skills/do-item/scripts/lib/tracker/keys.ts";
import { run } from "../../../shared/proc.ts";
import { followupBranch, isCommitOid } from "./followup-checkout.ts";
import type { JoinTargets } from "./port.ts";

type Pull = JoinTargets["pullRequests"][number];

/** The commit a name match must prove. An open request needs only its branch. */
function requiredCommit(branch: string, pr: Pull): string | undefined {
  const start = pr.merged?.mergeOid ?? pr.merged?.headOid;
  if (isCommitOid(start) && branch === followupBranch(pr.number, start))
    return start;
  return branch === pr.head ? pr.merged?.headOid : undefined;
}

async function containsCommit(
  path: string,
  commit: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (path === "" || !isCommitOid(commit)) return false;
  const ancestry = await run(
    ["git", "merge-base", "--is-ancestor", commit, "HEAD"],
    {
      cwd: path,
      timeoutSec: 2,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return ancestry.code === 0;
}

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
  for (const pr of join.pullRequests) {
    const matches =
      pr.merged === undefined
        ? branch === pr.head
        : await containsCommit(path, requiredCommit(branch, pr), signal);
    if (matches) prs.push(pr.number);
  }
  return { prs, items: key === null ? [] : [key] };
}
