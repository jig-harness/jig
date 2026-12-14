import { keyFromBranch } from "../../../skills/do-item/scripts/lib/tracker/keys.ts";
import { run, type RunResult } from "../../../shared/proc.ts";
import { currentMs } from "../../../shared/time.ts";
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

function git(
  path: string,
  args: string[],
  signal?: AbortSignal,
  timeoutSec = 2,
) {
  return run(["git", ...args], {
    cwd: path,
    timeoutSec,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    redactStderr: createDiagnosticRedactor(omissions(process.env)),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Whether a read answered on its own terms: it ran, finished and was not cancelled or killed. */
export function answered(result: RunResult, signal?: AbortSignal): boolean {
  return (
    !result.timedOut &&
    !result.spawnFailed &&
    !result.bufferExceeded &&
    result.signal === undefined &&
    signal?.aborted !== true
  );
}

/** A partial clone is configured when the clone's own config names a partial-clone remote or enables a promisor. */
function configuresPartialClone(output: string): boolean {
  return output.split("\n").some((line) => {
    const [key = "", ...rest] = line.trim().split(/\s+/);
    const value = rest.join(" ").toLowerCase();
    if (key.toLowerCase() === "extensions.partialclone") return value !== "";
    return key.toLowerCase().endsWith(".promisor")
      ? ["true", "yes", "on", "1"].includes(value)
      : false;
  });
}

/** One budget for the whole clone-wide proof, in seconds. */
const PROOF_BUDGET_SEC = 8;

/**
 * `null` when the clone's history is whole: neither shallow nor partial, and
 * every commit HEAD reaches reads. Otherwise, why that is not proven. The
 * proof shares one budget across its probes.
 */
async function wholeHistoryUnproven(
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const started = currentMs();
  const left = () =>
    Math.max(1, Math.ceil(PROOF_BUDGET_SEC - (currentMs() - started) / 1000));
  const shallow = await git(
    path,
    ["rev-parse", "--is-shallow-repository"],
    signal,
    left(),
  );
  if (shallow.code !== 0 || !answered(shallow, signal))
    return runDiagnostic("git rev-parse", shallow, signal);
  if (shallow.stdout.trim() !== "false")
    return "the clone is shallow, so its history may hold a commit it lacks";
  // Exit 0: some partial-clone setting is present; 1: none is.
  const partial = await git(
    path,
    [
      "config",
      "--local",
      "--get-regexp",
      String.raw`^(extensions\.partialclone|remote\..*\.promisor)$`,
    ],
    signal,
    left(),
  );
  if (partial.code === 0 && answered(partial, signal)) {
    if (configuresPartialClone(partial.stdout))
      return "the clone is partial, so its history may hold a commit it lacks";
  } else if (partial.code !== 1 || !answered(partial, signal))
    return runDiagnostic("git config", partial, signal);
  // Some damage to the store is silent, so walk HEAD's history from the
  // commit objects themselves (not the commit-graph file, which can answer
  // without them): it reads whole only when every commit in it is readable.
  // A history too long to walk within the budget stays unverifiable.
  const walk = await git(
    path,
    ["-c", "core.commitGraph=false", "rev-list", "--count", "HEAD"],
    signal,
    left(),
  );
  if (walk.code !== 0 || !answered(walk, signal) || walk.stderr.trim() !== "")
    return runDiagnostic("git rev-list", walk, signal);
  return null;
}

/** The clone-wide proof, asked once per path for one listing. */
export type HistoryProofs = Map<string, Promise<string | null>>;

/**
 * `null` when the checkout's history provably lacks `commit`: the clone does
 * not hold the object and its history is whole. Otherwise, why that is not
 * proven.
 */
async function absenceUnproven(
  path: string,
  commit: string,
  signal: AbortSignal | undefined,
  proofs: HistoryProofs,
): Promise<string | null> {
  // Asked whether an object exists, cat-file exits 1 and prints nothing when
  // the clone does not hold it, and prints an error when part of the store
  // cannot be read.
  const object = await git(path, ["cat-file", "-e", commit], signal);
  if (object.code === 0 && answered(object, signal))
    return "the clone holds the commit, yet its ancestry did not read";
  if (
    object.code !== 1 ||
    !answered(object, signal) ||
    object.stderr.trim() !== ""
  )
    return runDiagnostic("git cat-file", object, signal);
  let proof = proofs.get(path);
  if (proof === undefined) {
    proof = wholeHistoryUnproven(path, signal);
    proofs.set(path, proof);
  }
  return proof;
}

async function containsCommit(
  path: string,
  commit: string | undefined,
  signal: AbortSignal | undefined,
  proofs: HistoryProofs,
): Promise<{ present: boolean; diagnostic?: string }> {
  if (path === "" || !isCommitOid(commit)) return { present: false };
  const ancestry = await git(
    path,
    ["merge-base", "--is-ancestor", commit, "HEAD"],
    signal,
  );
  if (ancestry.code === 0 && answered(ancestry, signal))
    return { present: true };
  if (ancestry.code === 1 && answered(ancestry, signal))
    return { present: false };
  const failure = runDiagnostic("git merge-base", ancestry, signal);
  if (!answered(ancestry, signal))
    return { present: false, diagnostic: failure };
  const why = await absenceUnproven(path, commit, signal, proofs);
  return why === null
    ? { present: false }
    : {
        present: false,
        diagnostic: diagnostic(
          `${why}; first, ${failure}`,
          omissions(process.env),
        ),
      };
}

function runDiagnostic(
  command: string,
  result: RunResult,
  signal?: AbortSignal,
): string {
  const state = result.spawnFailed
    ? "could not start"
    : signal?.aborted === true
      ? "was cancelled"
      : result.timedOut
        ? "timed out"
        : `exited ${result.code}`;
  return diagnostic(
    `${command} ${state}${result.stderrTail === "" ? "" : `: ${result.stderrTail}`}`,
    omissions(process.env),
  );
}

/** What a branch names, with ancestry proof for a merged pull request's workspace. */
export async function branchTargets(
  branch: string,
  join: JoinTargets,
  path: string,
  signal?: AbortSignal,
  proofs: HistoryProofs = new Map(),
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
        : await containsCommit(
            path,
            requiredCommit(branch, pr),
            signal,
            proofs,
          );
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
  proofs: HistoryProofs = new Map(),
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
      const seen = await containsCommit(path, commit, signal, proofs);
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
