// Verified pass-stamp for `bun scripts/gates.ts --fast --reuse-pass` (lefthook
// pre-push). Records the exact Git working-tree content hash, merge-base SHA,
// and Bun version inside the worktree's own `.git` directory when all fast
// checks pass. Any change to tracked files, staged files, untracked files,
// HEAD, or the merge base invalidates the stamp automatically.
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { swallow } from "../plugin/shared/errors.ts";
import { isRecord } from "../plugin/shared/guards.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { currentMs } from "../plugin/shared/time.ts";

const STAMP_FILENAME = "jig-fast-gates-pass.json";
export const STAMP_TTL_MS = 10 * 60_000;

export interface GateFingerprint {
  treeSha: string;
  baseSha: string;
  bunVersion: string;
}

interface GateStampRecord extends GateFingerprint {
  version: 1;
  recordedAtMs: number;
}

function gitText(
  root: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): string | null {
  const result = Bun.spawnSync(["git", "-C", resolve(root), ...args], {
    env: { ...withoutLeakyGitEnv(process.env), ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) return null;
  return result.stdout.toString().trim();
}

function workingTreeSha(root: string, gitDir: string): string | null {
  const status = gitText(root, [
    "status",
    "--porcelain",
    "--untracked-files=normal",
  ]);
  if (status === null) return null;
  if (status === "") return gitText(root, ["rev-parse", "HEAD^{tree}"]);

  // Hash tracked + untracked working-tree content into a disposable index copy
  // without mutating the repository's real index or working tree.
  const scratch = mkdtempSync(join(tmpdir(), "jig-gate-stamp-"));
  const tmpIndex = join(scratch, "index");
  try {
    const realIndex = join(gitDir, "index");
    if (existsSync(realIndex)) copyFileSync(realIndex, tmpIndex);
    const added = Bun.spawnSync(["git", "-C", resolve(root), "add", "-A"], {
      env: { ...withoutLeakyGitEnv(process.env), GIT_INDEX_FILE: tmpIndex },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (added.exitCode !== 0) return null;
    return gitText(root, ["write-tree"], { GIT_INDEX_FILE: tmpIndex });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function resolveGitDir(root: string): string | null {
  const raw = gitText(root, ["rev-parse", "--git-dir"]);
  return raw ? resolve(root, raw) : null;
}

/**
 * Compute the current repository content fingerprint: working-tree Git tree
 * SHA, merge-base with `origin/main` (or HEAD when absent), and Bun version.
 */
export function computeGateFingerprint(
  root: string,
): { gitDir: string; fingerprint: GateFingerprint } | null {
  const gitDir = resolveGitDir(root);
  if (gitDir === null) return null;
  const treeSha = workingTreeSha(root, gitDir);
  if (!treeSha) return null;
  const baseSha =
    gitText(root, ["merge-base", "HEAD", "origin/main"]) ??
    gitText(root, ["rev-parse", "HEAD"]) ??
    "";
  return {
    gitDir,
    fingerprint: { treeSha, baseSha, bunVersion: Bun.version },
  };
}

/** Persist a verified fast-gates pass stamp inside the worktree's `.git` dir. */
export function writeFastGatesStamp(root: string): void {
  const computed = computeGateFingerprint(root);
  if (computed === null) return;
  const record: GateStampRecord = {
    version: 1,
    ...computed.fingerprint,
    recordedAtMs: currentMs(),
  };
  try {
    writeFileSync(
      join(computed.gitDir, STAMP_FILENAME),
      JSON.stringify(record),
      { mode: 0o600 },
    );
  } catch (error) {
    swallow(error, "could not write verified fast-gates pass stamp");
  }
}

/**
 * Return the verified tree SHA when a fresh, matching pass stamp exists for
 * the exact current working tree, merge-base, and Bun version; else `null`.
 */
export function matchingFastGatesStamp(
  root: string,
  maxAgeMs = STAMP_TTL_MS,
): string | null {
  const computed = computeGateFingerprint(root);
  if (computed === null) return null;
  const stampPath = join(computed.gitDir, STAMP_FILENAME);
  if (!existsSync(stampPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(stampPath, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.recordedAtMs !== "number"
    )
      return null;
    const age = currentMs() - parsed.recordedAtMs;
    if (age < 0 || age > maxAgeMs) return null;
    const { treeSha, baseSha, bunVersion } = computed.fingerprint;
    if (
      parsed.treeSha !== treeSha ||
      parsed.baseSha !== baseSha ||
      parsed.bunVersion !== bunVersion
    )
      return null;
    return treeSha;
  } catch (error) {
    swallow(error, "unreadable fast-gates pass stamp; running gates normally");
    return null;
  }
}
