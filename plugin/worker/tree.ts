/**
 * Git-aware working tree fingerprints (`tree_clean`) and ephemeral detached
 * worktree lifecycle for `--mode patch`.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { errnoCode, swallow } from "../shared/errors.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { git, gitIdentityEnv } from "../shared/proc.ts";
import { GIT_READ_FLAGS, oneLine } from "../shared/repo-command.ts";

const GIT_TREE_TIMEOUT_SEC = 30;
const ADD_BATCH_SIZE = 200;

const SAFE_DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
] as const;

/**
 * Exact porcelain check excluding gitignored paths (`--ignored=no`) so
 * caches/build artifacts (`node_modules/`, `dist/`, `.context/`, `.cache/`)
 * never trip false dirty-tree failures while modified tracked files, staged
 * changes, non-ignored untracked files, and submodule changes are caught.
 */
const TREE_STATUS_ARGS = [
  ...GIT_READ_FLAGS,
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
  "--ignored=no",
  "--ignore-submodules=none",
] as const;

function gitOpts(cwd: string) {
  return {
    cwd,
    env: gitIdentityEnv(),
    stderr: "pipe" as const,
    timeoutSec: GIT_TREE_TIMEOUT_SEC,
  };
}

function hashUntrackedSymlink(
  hash: ReturnType<typeof createHash>,
  rel: string,
  full: string,
  st: Stats,
): Outcome<void, "git-failed"> {
  try {
    hash.update("<symlink>").update(readlinkSync(full));
    return ok(undefined);
  } catch (linkError) {
    const code = errnoCode(linkError);
    swallow(linkError, `untracked symlink ${rel} could not be read`);
    if (code === "EACCES" || code === "EPERM") {
      hash.update(`<unreadable-symlink ${code} ${st.mode} ${st.mtimeMs}>`);
      return ok(undefined);
    }
    return failed(
      "git-failed",
      `could not read untracked symlink ${rel} during tree fingerprint: ${oneLine(linkError instanceof Error ? linkError.message : String(linkError))}`,
      linkError,
    );
  }
}

function hashUntrackedRegularFile(
  hash: ReturnType<typeof createHash>,
  rel: string,
  full: string,
  st: Stats,
): Outcome<void, "git-failed"> {
  try {
    hash.update(readFileSync(full));
    return ok(undefined);
  } catch (readError) {
    const code = errnoCode(readError);
    swallow(readError, `untracked file ${rel} could not be read`);
    if (code === "EACCES" || code === "EPERM") {
      hash.update(`<unreadable ${code} ${st.mode} ${st.size} ${st.mtimeMs}>`);
      return ok(undefined);
    }
    return failed(
      "git-failed",
      `could not read untracked file ${rel} during tree fingerprint: ${oneLine(readError instanceof Error ? readError.message : String(readError))}`,
      readError,
    );
  }
}

function hashUntrackedEntry(
  hash: ReturnType<typeof createHash>,
  repoRoot: string,
  entry: string,
): Outcome<void, "git-failed"> {
  const rel = entry.slice(3);
  const full = join(repoRoot, rel);
  hash.update("\0").update(entry).update("\0");
  let st: Stats;
  try {
    st = lstatSync(full);
  } catch (statError) {
    return failed(
      "git-failed",
      `could not inspect untracked file ${rel} during tree fingerprint: ${oneLine(statError instanceof Error ? statError.message : String(statError))}`,
      statError,
    );
  }
  if (st.isSymbolicLink()) return hashUntrackedSymlink(hash, rel, full, st);
  if (!st.isFile()) {
    hash.update(`<non-regular ${st.mode} ${st.size} ${st.mtimeMs}>`);
    return ok(undefined);
  }
  return hashUntrackedRegularFile(hash, rel, full, st);
}

/**
 * Compute a deterministic SHA-256 fingerprint of `repoRoot` covering:
 * - `HEAD` commit oid (detects commits or branch/HEAD movement)
 * - `git status --porcelain=v1 -z --untracked-files=all --ignored=no --ignore-submodules=none`
 * - `git diff --binary --no-ext-diff --no-textconv --no-color --no-relative HEAD`
 * - `git diff --cached --binary --no-ext-diff --no-textconv --no-color --no-relative HEAD`
 * - Contents (or symlink target / `lstat` metadata) of non-ignored untracked (`?? `) entries.
 *
 * Gitignored paths are excluded (`--ignored=no`) so concurrent caches never
 * cause false dirty failures. Fails closed if any git read fails.
 */
export async function snapshotTree(
  repoRoot: string,
): Promise<Outcome<string, "git-failed">> {
  const [head, status, diff, cachedDiff] = await Promise.all([
    git(
      [...GIT_READ_FLAGS, "rev-parse", "--verify", "--quiet", "HEAD"],
      gitOpts(repoRoot),
    ),
    git([...TREE_STATUS_ARGS], gitOpts(repoRoot)),
    git(
      [...GIT_READ_FLAGS, "diff", "--binary", ...SAFE_DIFF_FLAGS, "HEAD"],
      gitOpts(repoRoot),
    ),
    git(
      [
        ...GIT_READ_FLAGS,
        "diff",
        "--cached",
        "--binary",
        ...SAFE_DIFF_FLAGS,
        "HEAD",
      ],
      gitOpts(repoRoot),
    ),
  ]);
  if (head.code !== 0)
    return failed(
      "git-failed",
      `git rev-parse HEAD failed in ${repoRoot}: ${oneLine(head.stderrTail || head.stderr)}`,
    );
  if (status.code !== 0)
    return failed(
      "git-failed",
      `git status failed in ${repoRoot}: ${oneLine(status.stderrTail || status.stderr)}`,
    );
  if (diff.code !== 0)
    return failed(
      "git-failed",
      `git diff HEAD failed in ${repoRoot}: ${oneLine(diff.stderrTail || diff.stderr)}`,
    );
  if (cachedDiff.code !== 0)
    return failed(
      "git-failed",
      `git diff --cached HEAD failed in ${repoRoot}: ${oneLine(cachedDiff.stderrTail || cachedDiff.stderr)}`,
    );

  const hash = createHash("sha256");
  hash
    .update(head.stdout)
    .update("\0")
    .update(status.stdout)
    .update("\0")
    .update(diff.stdout)
    .update("\0")
    .update(cachedDiff.stdout);
  for (const entry of status.stdout.split("\0")) {
    if (!entry.startsWith("?? ")) continue;
    const hashed = hashUntrackedEntry(hash, repoRoot, entry);
    if (!hashed.ok) return hashed;
  }
  return ok(hash.digest("hex"));
}

export interface EphemeralWorktree {
  readonly path: string;
  readonly cwd: string;
  readonly repoRoot: string;
  readonly baseCommit: string;
}

/** Create an ephemeral detached git worktree at `HEAD` outside `repoRoot`, under `worktreePath`. */
export async function createPatchWorktree(
  repoRoot: string,
  targetDir: string,
  worktreePath: string,
  removeWorktree: (
    repo: string,
    path: string,
  ) => Promise<boolean> = removePatchWorktree,
): Promise<
  Outcome<EphemeralWorktree, "git-failed" | "worktree-cleanup-failed">
> {
  const head = await git(
    [...GIT_READ_FLAGS, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    gitOpts(repoRoot),
  );
  const baseCommit = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseCommit))
    return failed(
      "git-failed",
      `could not resolve HEAD commit in ${repoRoot}: ${oneLine(head.stderrTail || head.stderr)}`,
    );

  mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });
  const added = await git(
    [
      ...GIT_READ_FLAGS,
      "worktree",
      "add",
      "--detach",
      worktreePath,
      baseCommit,
    ],
    gitOpts(repoRoot),
  );
  if (added.code !== 0) {
    const cleaned = await removeWorktree(repoRoot, worktreePath);
    const addReason = `git worktree add failed: ${oneLine(added.stderrTail || added.stderr)}`;
    if (!cleaned)
      return failed(
        "worktree-cleanup-failed",
        `${addReason}; partial ephemeral worktree at ${worktreePath} could not be removed`,
      );
    return failed("git-failed", addReason);
  }
  let resolvedPath = worktreePath;
  try {
    resolvedPath = realpathSync(worktreePath);
  } catch (error) {
    swallow(error, "worktree realpath fallback");
  }
  const rel = relative(resolve(repoRoot), resolve(targetDir));
  const candidateCwd =
    rel !== "" && !rel.startsWith("..")
      ? join(resolvedPath, rel)
      : resolvedPath;
  const cwd = existsSync(candidateCwd) ? candidateCwd : resolvedPath;
  return ok({ path: resolvedPath, cwd, repoRoot, baseCommit });
}

export interface PatchExport {
  patch: string;
  touchedFiles: string[];
}

/**
 * Export a binary-safe unified diff from an ephemeral worktree against
 * `baseCommit` (capturing both working-tree edits and any commits made inside
 * the worktree), staging intent-to-add (`git --literal-pathspecs add -N`) on
 * new non-ignored untracked files first.
 */
export async function exportWorktreePatch(
  worktreePath: string,
  baseCommit = "HEAD",
): Promise<Outcome<PatchExport, "git-failed">> {
  const untracked = await git(
    [...GIT_READ_FLAGS, "ls-files", "--others", "--exclude-standard", "-z"],
    gitOpts(worktreePath),
  );
  if (untracked.code !== 0)
    return failed(
      "git-failed",
      `git ls-files failed: ${oneLine(untracked.stderrTail || untracked.stderr)}`,
    );
  const newFiles = untracked.stdout.split("\0").filter((entry) => entry !== "");
  for (let i = 0; i < newFiles.length; i += ADD_BATCH_SIZE) {
    const batch = newFiles.slice(i, i + ADD_BATCH_SIZE);
    const staged = await git(
      [...GIT_READ_FLAGS, "--literal-pathspecs", "add", "-N", "--", ...batch],
      gitOpts(worktreePath),
    );
    if (staged.code !== 0)
      return failed(
        "git-failed",
        `git add -N failed: ${oneLine(staged.stderrTail || staged.stderr)}`,
      );
  }

  const diff = await git(
    [
      ...GIT_READ_FLAGS,
      "diff",
      "--binary",
      ...SAFE_DIFF_FLAGS,
      "--src-prefix=a/",
      "--dst-prefix=b/",
      baseCommit,
    ],
    gitOpts(worktreePath),
  );
  if (diff.code !== 0)
    return failed(
      "git-failed",
      `git diff ${baseCommit} failed: ${oneLine(diff.stderrTail || diff.stderr)}`,
    );

  const names = await git(
    [
      ...GIT_READ_FLAGS,
      "diff",
      "--name-only",
      "-z",
      ...SAFE_DIFF_FLAGS,
      baseCommit,
    ],
    gitOpts(worktreePath),
  );
  if (names.code !== 0)
    return failed(
      "git-failed",
      `git diff --name-only ${baseCommit} failed: ${oneLine(names.stderrTail || names.stderr)}`,
    );
  const touchedFiles = [
    ...new Set(names.stdout.split("\0").filter((entry) => entry !== "")),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return ok({ patch: diff.stdout, touchedFiles });
}

function listedWorktreePaths(porcelain: string): Set<string> {
  const listed = new Set<string>();
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const raw = line.slice("worktree ".length).trim();
    if (raw === "") continue;
    listed.add(resolve(raw));
    try {
      listed.add(realpathSync(raw));
    } catch (error) {
      if (errnoCode(error) !== "ENOENT")
        swallow(error, `worktree path ${raw} could not be resolved`);
    }
  }
  return listed;
}

/**
 * Unconditionally remove an ephemeral worktree (`git worktree remove --force`
 * + fallback directory removal + `git worktree prune`) and verify it is gone
 * both on disk and from `git worktree list`.
 */
export async function removePatchWorktree(
  repoRoot: string,
  worktreePath: string,
): Promise<boolean> {
  const removed = await git(
    [...GIT_READ_FLAGS, "worktree", "remove", "--force", worktreePath],
    gitOpts(repoRoot),
  );
  if (removed.code !== 0) {
    swallow(
      new Error(
        oneLine(removed.stderrTail || removed.stderr) || `exit ${removed.code}`,
      ),
      `git worktree remove failed for ${worktreePath}`,
    );
    if (existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch (error) {
        swallow(error, "fallback removal of ephemeral worktree failed");
      }
    }
  }
  const pruned = await git(
    [...GIT_READ_FLAGS, "worktree", "prune"],
    gitOpts(repoRoot),
  );
  if (pruned.code !== 0) {
    swallow(
      new Error(
        oneLine(pruned.stderrTail || pruned.stderr) || `exit ${pruned.code}`,
      ),
      "git worktree prune failed after worker teardown",
    );
  }
  if (existsSync(worktreePath)) return false;
  const list = await git(
    [...GIT_READ_FLAGS, "worktree", "list", "--porcelain"],
    gitOpts(repoRoot),
  );
  if (list.code !== 0) {
    swallow(
      new Error(oneLine(list.stderrTail || list.stderr) || `exit ${list.code}`),
      "git worktree list failed while verifying teardown",
    );
    return false;
  }
  const listed = listedWorktreePaths(list.stdout);
  return !listed.has(resolve(worktreePath));
}
