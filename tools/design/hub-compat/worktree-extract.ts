// Scope: shared git and worktree extraction helpers for hub compatibility
// snapshot recording, alternate-root checks, and protected-base verification.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SnapshotMeta } from "./snapshot.ts";
import { type ContractSnapshot, HubCompatError } from "./types.ts";
import { validateSnapshot } from "./window.ts";

export const GIT = Bun.which("git", { PATH: "/usr/bin:/bin" }) ?? "git";
export const CHECKOUT_ROOT = resolve(import.meta.dir, "..", "..", "..");

const SAFE_REV_RE = /^[A-Za-z0-9._/^~@{}:-]+$/;

function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function sameCheckoutRoot(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

export function assertSafeGitRev(rev: string): void {
  if (rev.startsWith("-") || !SAFE_REV_RE.test(rev)) {
    throw new HubCompatError(`invalid git revision "${rev}"`);
  }
}

export function gitOutput(root: string, args: string[]): string {
  const run = spawnSync(GIT, ["-C", root, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error !== undefined || run.status !== 0) {
    throw new HubCompatError(
      `git ${args.join(" ")} failed: ${run.error?.message ?? (run.stderr || `exit ${run.status}`).trim()}`,
    );
  }
  return run.stdout.trim();
}

export function extractSnapshotFromWorktree(
  toolRoot: string,
  wtDir: string,
  label: string,
  meta: SnapshotMeta,
): ContractSnapshot {
  const helperPath = join(import.meta.dir, "extract-from-worktree.ts");
  const run = spawnSync(
    process.execPath,
    [
      helperPath,
      "--worktree",
      wtDir,
      "--id",
      meta.id,
      "--kind",
      meta.kind,
      "--commit",
      meta.commit,
      "--date",
      meta.releasedAt,
    ],
    {
      cwd: toolRoot,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (run.error !== undefined || run.status !== 0) {
    const detail =
      run.error?.message ?? (run.stderr || `exit ${run.status}`).trim();
    throw new HubCompatError(
      `extracting contract from ${label} failed: ${detail}`,
    );
  }
  const validated = validateSnapshot(JSON.parse(run.stdout), label);
  if (validated.snapshot === undefined) {
    throw new HubCompatError(
      validated.error ?? `invalid snapshot from ${label}`,
    );
  }
  return validated.snapshot;
}

function linkNodeModules(root: string, wtDir: string): void {
  const rootNodeModules = join(root, "node_modules");
  const wtNodeModules = join(wtDir, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
    symlinkSync(rootNodeModules, wtNodeModules, "dir");
  }
}

function prepareWorktreeProtocol(wtDir: string, rev: string): void {
  const genScript = join(
    wtDir,
    "packages",
    "protocol",
    "scripts",
    "generate.ts",
  );
  const genEntry = join(
    wtDir,
    "packages",
    "protocol",
    "generated",
    "contract",
    "index.ts",
  );
  if (!existsSync(genScript) || existsSync(genEntry)) return;
  const run = spawnSync(process.execPath, [genScript], {
    cwd: join(wtDir, "packages", "protocol"),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (run.error !== undefined || run.status !== 0) {
    const detail =
      run.error?.message ?? (run.stderr || `exit ${run.status}`).trim();
    throw new HubCompatError(
      `generating protocol artifacts in worktree for ${rev} failed: ${detail}`,
    );
  }
}

export function extractSnapshotFromGitCommit(
  root: string,
  rev: string,
  meta: SnapshotMeta,
): ContractSnapshot {
  assertSafeGitRev(rev);
  const wtDir = mkdtempSync(join(tmpdir(), "jig-hub-compat-git-"));
  try {
    gitOutput(root, ["worktree", "add", "--detach", wtDir, rev]);
    linkNodeModules(root, wtDir);
    prepareWorktreeProtocol(wtDir, rev);
    return extractSnapshotFromWorktree(root, wtDir, `commit ${rev}`, meta);
  } finally {
    spawnSync(GIT, ["-C", root, "worktree", "remove", "--force", wtDir], {
      encoding: "utf8",
      timeout: 60_000,
    });
    rmSync(wtDir, { recursive: true, force: true });
  }
}
