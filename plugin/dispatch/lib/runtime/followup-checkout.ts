/** A fresh follow-up uses a branch of its own, pinned to the merged request's head. */
import { failed, ok } from "../../../shared/outcome.ts";
import { run } from "../../../shared/proc.ts";
import type { PullRequestTarget } from "./port.ts";

export function followupBranch(pr: number): string {
  return `jig-followup/pr-${pr}`;
}

export function isCommitOid(oid: string | undefined): oid is string {
  return oid !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);
}

export async function followupCheckout(
  path: string,
  { pr, headOid }: PullRequestTarget,
  timeoutMs: number,
) {
  const refuse = (why: string) =>
    failed("followup-head-unverified", `PR #${pr}: ${why}`);
  if (!isCommitOid(headOid))
    return refuse("the merged head commit did not read");
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const present = () =>
    run(["git", "cat-file", "-e", `${headOid}^{commit}`], {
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
        `refs/pull/${pr}/head`,
      ],
      { cwd: path, timeoutSec },
    );
    if (fetched.code !== 0 || (await present()).code !== 0)
      return refuse(
        `could not read merged head ${headOid} from the clone or its pull request ref`,
      );
  }
  return ok({
    branch: followupBranch(pr),
    base: headOid,
    expectedHead: headOid,
  });
}
