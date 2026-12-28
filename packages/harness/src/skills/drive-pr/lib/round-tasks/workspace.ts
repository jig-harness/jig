/**
 * The git reads and the git writes a round task makes in its workspace (the
 * conflict round's base merge, and the reset that drops a failed procedure's
 * commits), and the files it writes under its output directory.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../../../../../plugin/shared/drive/proc.ts";
import type { ArtifactRef } from "./orders.ts";

const GIT_TIMEOUT_SEC = 120;

/** Run git in `workspace`; its trimmed stdout, or `null` when it failed. */
export async function gitOut(
  workspace: string,
  args: string[],
): Promise<string | null> {
  const r = await git(args, { cwd: workspace, timeoutSec: GIT_TIMEOUT_SEC });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** A git failure: the command and the tail of what it printed on stderr. */
class GitFailure extends Error {}

/** Run git in `workspace`; its stdout. A failed git throws a `GitFailure` naming it. */
async function gitStrict(workspace: string, args: string[]): Promise<string> {
  const r = await git(args, { cwd: workspace, timeoutSec: GIT_TIMEOUT_SEC });
  if (r.code !== 0)
    throw new GitFailure(
      `git ${args[0]} failed (exit ${r.code}): ${r.stderrTail.trim()}`,
    );
  return r.stdout;
}

/** Whether the workspace holds `sha` as a commit. */
export async function hasCommit(
  workspace: string,
  sha: string,
): Promise<boolean> {
  const r = await git(["cat-file", "-e", `${sha}^{commit}`], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return r.code === 0;
}

/** Put the workspace back at `sha`, dropping what a failed procedure left; git's complaint, or `null`. */
export async function resetTo(
  workspace: string,
  sha: string,
): Promise<string | null> {
  if (await mergeInProgress(workspace)) {
    const aborted = await abortMerge(workspace);
    if (aborted !== null) return aborted;
  }
  const r = await git(["reset", "--hard", "-q", sha], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  if (r.code !== 0) return `git reset: ${r.stderrTail.trim()}`;
  // `-ff`: a single `-f` leaves an untracked folder holding its own `.git`
  // and still exits 0. `git clean` removes a symbolic link, never its target.
  const cleaned = await git(["clean", "-ffdq"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return cleaned.code === 0 ? null : `git clean: ${cleaned.stderrTail.trim()}`;
}

/** The workspace's HEAD commit, or `null` when it cannot be read. */
export function headOf(workspace: string): Promise<string | null> {
  return gitOut(workspace, ["rev-parse", "HEAD"]);
}

/** Whether `ancestor` is an ancestor of (or equal to) `HEAD`; a git failure other than "not an ancestor" throws. */
export async function descendsFrom(
  workspace: string,
  ancestor: string,
): Promise<boolean> {
  const r = await git(["merge-base", "--is-ancestor", ancestor, "HEAD"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new GitFailure(
    `git merge-base failed (exit ${r.code}): ${r.stderrTail.trim()}`,
  );
}

/** The commits on `HEAD` that `since` does not have, newest first; a git failure throws. */
export async function commitsSince(
  workspace: string,
  since: string,
): Promise<string[]> {
  const out = (
    await gitStrict(workspace, ["rev-list", `${since}..HEAD`])
  ).trim();
  return out === "" ? [] : out.split("\n");
}

/** Whether a merge is stopped in the workspace (its `MERGE_HEAD` exists). */
export async function mergeInProgress(workspace: string): Promise<boolean> {
  const r = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return r.code === 0;
}

/** Merge `baseSha` into `HEAD`: `clean` when git concluded it, `stopped` on conflicts, `failed` with git's stderr tail. */
export async function mergeBase(
  workspace: string,
  baseSha: string,
): Promise<
  { outcome: "clean" | "stopped" } | { outcome: "failed"; detail: string }
> {
  const r = await git(["merge", "--no-edit", "--no-ff", baseSha], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  if (r.code === 0) return { outcome: "clean" };
  if (await mergeInProgress(workspace)) return { outcome: "stopped" };
  return { outcome: "failed", detail: r.stderrTail.trim() };
}

/** Abandon a stopped merge, leaving the workspace at its head; git's complaint when the abort failed, else `null`. */
export async function abortMerge(workspace: string): Promise<string | null> {
  const r = await git(["merge", "--abort"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return r.code === 0 ? null : `git merge --abort: ${r.stderrTail.trim()}`;
}

/** The binary diff from `from` to `HEAD`; a git failure throws. */
export function diffSince(workspace: string, from: string): Promise<string> {
  return gitStrict(workspace, ["diff", "--binary", from, "HEAD"]);
}

/** `sha256:<hex>` of `bytes`, the protocol's digest form. */
export function sha256Digest(bytes: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Write one artifact file under `outDir` and describe it. */
export function writeArtifact(
  outDir: string,
  outputDir: string,
  artifactId: string,
  kind: ArtifactRef["kind"],
  name: string,
  content: string,
): ArtifactRef {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, name), content);
  return {
    artifactId,
    kind,
    relativePath: `${outputDir}/${name}`,
    digest: sha256Digest(content),
    sizeBytes: Buffer.byteLength(content),
  };
}
