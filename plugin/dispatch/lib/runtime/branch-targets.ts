import { keyFromBranch } from "../../../skills/do-item/scripts/lib/tracker/keys.ts";
import { run, type RunResult } from "../../../shared/proc.ts";
import { followupBranch, isCommitOid } from "./followup-checkout.ts";
import { diagnostic, omissions } from "./process-diagnostic.ts";
import { createDiagnosticRedactor } from "./process-spool.ts";
import type { JoinTargets } from "./port.ts";

type Pull = JoinTargets["pullRequests"][number];

/** The commit a name match must prove. An open request needs only its branch. */
function requiredCommit(branch: string, pr: Pull): string | undefined {
  const start = pr.merged?.mergeOid ?? pr.merged?.headOid;
  if (isCommitOid(start) && branch === followupBranch(pr.number, start))
    return start;
  return branch === pr.head ? pr.merged?.headOid : undefined;
}

function git(path: string, args: string[], signal?: AbortSignal) {
  return run(["git", ...args], {
    cwd: path,
    timeoutSec: 2,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    redactStderr: createDiagnosticRedactor(omissions(process.env)),
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * Whether the checkout's history provably lacks `commit`: the clone does not
 * hold the object, and its history is whole (neither shallow nor partial),
 * so every commit HEAD reaches is local and `commit` cannot be among them.
 * Any read that does not answer plainly leaves it unproven.
 */
async function provablyAbsent(
  path: string,
  commit: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const shallow = await git(
    path,
    ["rev-parse", "--is-shallow-repository"],
    signal,
  );
  if (shallow.code !== 0 || shallow.stdout.trim() !== "false") return false;
  // Exit 1: no partial-clone extension and no promisor remote is configured.
  const partial = await git(
    path,
    [
      "config",
      "--get-regexp",
      String.raw`^(extensions\.partialclone|remote\..*\.promisor)$`,
    ],
    signal,
  );
  if (partial.code !== 1 || partial.timedOut || partial.spawnFailed)
    return false;
  // Exit 1, without the peel: the object is not in the clone.
  const object = await git(path, ["cat-file", "-e", commit], signal);
  return object.code === 1 && !object.timedOut && !object.spawnFailed;
}

async function containsCommit(
  path: string,
  commit: string | undefined,
  signal?: AbortSignal,
): Promise<{ present: boolean; diagnostic?: string }> {
  if (path === "" || !isCommitOid(commit)) return { present: false };
  const ancestry = await git(
    path,
    ["merge-base", "--is-ancestor", commit, "HEAD"],
    signal,
  );
  if (ancestry.code === 0) return { present: true };
  if (ancestry.code === 1) return { present: false };
  if (
    !ancestry.timedOut &&
    !ancestry.spawnFailed &&
    (await provablyAbsent(path, commit, signal))
  )
    return { present: false };
  return { present: false, diagnostic: runDiagnostic(ancestry) };
}

function runDiagnostic(result: RunResult): string {
  const state = result.spawnFailed
    ? "could not start"
    : result.timedOut
      ? "timed out"
      : `exited ${result.code}`;
  return diagnostic(
    `git merge-base ${state}${result.stderrTail === "" ? "" : `: ${result.stderrTail}`}`,
    omissions(process.env),
  );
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
  const diagnostics: string[] = [];
  for (const pr of join.pullRequests) {
    const match =
      pr.merged === undefined
        ? { present: branch === pr.head }
        : await containsCommit(path, requiredCommit(branch, pr), signal);
    if (match.present || match.diagnostic !== undefined) prs.push(pr.number);
    if (match.diagnostic !== undefined)
      diagnostics.push(`PR #${pr.number}: ${match.diagnostic}`);
  }
  return {
    prs,
    items: key === null ? [] : [key],
    ...(diagnostics.length === 0
      ? {}
      : { unverifiableReason: diagnostics.join("; ") }),
  };
}

/**
 * The explicit pull request links of a workspace that still hold: a link to
 * a merged pull request counts only while the checkout's history holds the
 * pull request's merge or head commit, so a workspace reset to an older
 * commit no longer joins it. A link to any other pull request stands.
 */
export async function verifiedLinks(
  linked: readonly number[],
  join: JoinTargets,
  path: string,
  signal?: AbortSignal,
) {
  const prs: number[] = [];
  const diagnostics: string[] = [];
  for (const number of linked) {
    const merged = join.pullRequests.find((p) => p.number === number)?.merged;
    if (merged === undefined) {
      prs.push(number);
      continue;
    }
    let present = false;
    let failed: string | undefined;
    const usable = [merged.mergeOid, merged.headOid].filter(isCommitOid);
    if (usable.length === 0)
      failed = "no usable merge or head commit to check the link against";
    for (const commit of usable) {
      const seen = await containsCommit(path, commit, signal);
      present ||= seen.present;
      failed ??= seen.diagnostic;
    }
    if (present || failed !== undefined) prs.push(number);
    if (!present && failed !== undefined)
      diagnostics.push(`PR #${number}: ${failed}`);
  }
  return {
    prs,
    ...(diagnostics.length === 0
      ? {}
      : { unverifiableReason: diagnostics.join("; ") }),
  };
}
