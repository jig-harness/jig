/**
 * The git reads and the one git write (the conflict round's base merge) a
 * round task makes in its workspace, and the files it writes under its
 * output directory.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../proc.ts";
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

/** The workspace's HEAD commit, or `null` when it cannot be read. */
export function headOf(workspace: string): Promise<string | null> {
  return gitOut(workspace, ["rev-parse", "HEAD"]);
}

/** Whether `ancestor` is an ancestor of (or equal to) `HEAD`. */
export async function descendsFrom(
  workspace: string,
  ancestor: string,
): Promise<boolean> {
  const r = await git(["merge-base", "--is-ancestor", ancestor, "HEAD"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return r.code === 0;
}

/** The commits on `HEAD` that `since` does not have, newest first. */
export async function commitsSince(
  workspace: string,
  since: string,
): Promise<string[]> {
  const out = await gitOut(workspace, ["rev-list", `${since}..HEAD`]);
  return out === null || out === "" ? [] : out.split("\n");
}

/** Whether a merge is stopped in the workspace (its `MERGE_HEAD` exists). */
export async function mergeInProgress(workspace: string): Promise<boolean> {
  const r = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return r.code === 0;
}

/** Merge `baseSha` into `HEAD`: `clean` when git concluded it, `stopped` on conflicts. */
export async function mergeBase(
  workspace: string,
  baseSha: string,
): Promise<"clean" | "stopped" | "failed"> {
  const r = await git(["merge", "--no-edit", "--no-ff", baseSha], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  if (r.code === 0) return "clean";
  return (await mergeInProgress(workspace)) ? "stopped" : "failed";
}

/** Abandon a stopped merge, leaving the workspace at its head. */
export async function abortMerge(workspace: string): Promise<void> {
  await git(["merge", "--abort"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
}

/** The binary diff from `from` to `HEAD`. */
export async function diffSince(
  workspace: string,
  from: string,
): Promise<string | null> {
  const r = await git(["diff", "--binary", from, "HEAD"], {
    cwd: workspace,
    timeoutSec: GIT_TIMEOUT_SEC,
  });
  return r.code === 0 ? r.stdout : null;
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
