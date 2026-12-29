/** A fresh follow-up uses a branch of its own, pinned to the merge result when available. */
import { failed, ok } from "../../../shared/outcome.ts";
import { run } from "../../../shared/proc.ts";
import { currentMs } from "../../../shared/time.ts";
import type { PullRequestTarget } from "./port.ts";
import {
  diagnostic as sanitizeDiagnostic,
  omissions,
} from "./process-diagnostic.ts";
import { createDiagnosticRedactor } from "./process-spool.ts";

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
  const started = currentMs();
  const timeoutSec = () =>
    Math.max(
      1,
      Math.ceil(Math.max(1, timeoutMs - (currentMs() - started)) / 1000),
    );
  const diagnostic = (what: string, result: Awaited<ReturnType<typeof run>>) =>
    sanitizeDiagnostic(
      `${what} ${result.spawnFailed ? "could not start" : result.timedOut ? "timed out" : `exited ${result.code}`}${result.stderrTail === "" ? "" : `: ${result.stderrTail}`}`,
      omissions(process.env),
    );
  const present = () =>
    run(["git", "cat-file", "-e", `${commit}^{commit}`], {
      cwd: path,
      timeoutSec: timeoutSec(),
      redactStderr: createDiagnosticRedactor(omissions(process.env)),
    });
  const local = await present();
  if (local.code !== 0) {
    const fetched = await run(
      [
        "git",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        mergeOid ?? `refs/pull/${pr}/head`,
      ],
      {
        cwd: path,
        timeoutSec: timeoutSec(),
        redactStderr: createDiagnosticRedactor(omissions(process.env)),
      },
    );
    if (fetched.code !== 0)
      return refuse(
        `could not fetch commit ${commit} from origin (${diagnostic("git fetch", fetched)})`,
      );
    const verified = await present();
    if (verified.code !== 0)
      return refuse(
        `origin fetched but could not read commit ${commit} (${diagnostic("git cat-file", verified)})`,
      );
  }
  return ok({
    branch: followupBranch(pr, commit),
    base: commit,
    expectedHead: commit,
  });
}
