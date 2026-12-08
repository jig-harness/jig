/** A fresh follow-up uses a branch of its own, pinned to the merge result when available. */
import { failed, ok } from "../../../shared/outcome.ts";
import { run } from "../../../shared/proc.ts";
import type { PullRequestTarget } from "./port.ts";

export function followupBranch(pr: number, commit: string): string {
  return `jig-followup/pr-${pr}-${commit}`;
}

export function isCommitOid(oid: string | undefined): oid is string {
  return oid !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);
}

export async function followupCheckout(
  path: string,
  { pr, headOid, mergeOid }: PullRequestTarget,
  timeoutMs: number,
) {
  const refuse = (why: string) =>
    failed("followup-head-unverified", `PR #${pr}: ${why}`);
  const commit = mergeOid ?? headOid;
  if (!isCommitOid(commit))
    return refuse("the merge and head commits did not read");
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const present = () =>
    run(["git", "cat-file", "-e", `${commit}^{commit}`], {
      cwd: path,
      timeoutSec,
    });
  if ((await present()).code !== 0) {
    const fetched = await run(
      [
        "git",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        mergeOid ?? `refs/pull/${pr}/head`,
      ],
      { cwd: path, timeoutSec },
    );
    if (fetched.code !== 0 || (await present()).code !== 0)
      return refuse(`could not read commit ${commit} from the clone or origin`);
  }
  return ok({
    branch: followupBranch(pr, commit),
    base: commit,
    expectedHead: commit,
  });
}
