/**
 * Lazily-built, per-worker git repository templates for drive-pr tests.
 *
 * Each template is built once inside the worker's `tmpdir()` (auto-cleaned on
 * worker exit) and NEVER has `cloneKey()` / `scopedStateDir()` run against it
 * (so no `.git/drive-pr-clone-id` is ever copied across tests). Callers copy
 * templates with `cpSync(..., { recursive: true })` so every test owns an
 * independent git repository with zero `git init` / `git commit` forks.
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

let templateRoot: string | null = null;
function rootDir(): string {
  if (templateRoot === null) {
    templateRoot = mkdtempSync(join(tmpdir(), "drive-pr-repo-tpl-"));
  }
  return templateRoot;
}

function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string | undefined>,
  gitBin = "git",
): string {
  const r = Bun.spawnSync([gitBin, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0, `git ${args.join(" ")}`);
  return r.stdout.toString().trim();
}

interface RepoTemplate {
  dir: string;
  head: string;
}

let cleanTpl: RepoTemplate | null = null;
let otherTpl: RepoTemplate | null = null;
let withOriginTpl: RepoTemplate | null = null;
let emptyTpl: string | null = null;
let seededEmptyTpl: string | null = null;
let trackedTpl: { origin: string; tree: string } | null = null;
let attachTpl: {
  remote: string;
  primary: string;
  hooks: string;
  head: string;
} | null = null;

function buildTwoCommitTemplate(
  slot: string,
  seedLabel: string,
  env: Record<string, string>,
): RepoTemplate {
  const dir = join(rootDir(), slot);
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-q", "-b", "main"], env);
  runGit(dir, ["config", "maintenance.auto", "false"], env);
  runGit(dir, ["config", "user.email", "probe@example.invalid"], env);
  runGit(dir, ["config", "user.name", "drive-pr probe"], env);
  runGit(dir, ["config", "commit.gpgsign", "false"], env);
  runGit(dir, ["config", "core.autocrlf", "false"], env);
  runGit(dir, ["config", "core.hooksPath", "/dev/null"], env);
  writeFileSync(join(dir, "seed.txt"), `${seedLabel}\n`);
  runGit(dir, ["add", "-A"], env);
  runGit(dir, ["commit", "-qm", `seed ${seedLabel}`, "--no-verify"], env);
  writeFileSync(join(dir, "seed.txt"), `${seedLabel} fixed\n`);
  runGit(dir, ["add", "-A"], env);
  runGit(dir, ["commit", "-qm", `fix ${seedLabel}`, "--no-verify"], env);
  const head = runGit(dir, ["rev-parse", "HEAD"], env);
  return { dir, head };
}

/** Copy a two-commit clean scratch repository into `destDir`. */
export function copyScratchClean(
  destDir: string,
  env: Record<string, string>,
): { dir: string; head: string } {
  cleanTpl ??= buildTwoCommitTemplate("clean", "scratch-clean", env);
  cpSync(cleanTpl.dir, destDir, { recursive: true });
  return { dir: destDir, head: cleanTpl.head };
}

/**
 * Copy a two-commit scratch repository whose history is completely disjoint
 * from `copyScratchClean` (different commit tree/messages).
 */
export function copyScratchOther(
  destDir: string,
  env: Record<string, string>,
): { dir: string; head: string } {
  otherTpl ??= buildTwoCommitTemplate("other", "scratch-other", env);
  cpSync(otherTpl.dir, destDir, { recursive: true });
  return { dir: destDir, head: otherTpl.head };
}

/**
 * Copy a two-commit scratch repository pre-wired with `origin` =
 * `git@github.com:example-org/example-repo.git` and
 * `refs/remotes/origin/develop` pointing at `HEAD~1`.
 */
export function copyScratchWithOrigin(
  destDir: string,
  env: Record<string, string>,
): { dir: string; head: string } {
  if (withOriginTpl === null) {
    const dir = join(rootDir(), "with-origin");
    const base = copyScratchClean(dir, env);
    runGit(
      dir,
      [
        "remote",
        "add",
        "origin",
        "git@github.com:example-org/example-repo.git",
      ],
      env,
    );
    const parent = runGit(dir, ["rev-parse", "HEAD~1"], env);
    runGit(dir, ["update-ref", "refs/remotes/origin/develop", parent], env);
    withOriginTpl = { dir, head: base.head };
  }
  cpSync(withOriginTpl.dir, destDir, { recursive: true });
  return { dir: destDir, head: withOriginTpl.head };
}

/**
 * Copy an empty (`git init -q -b main`) or single-empty-commit repository into
 * `destDir`.
 */
export function copyEmptyRepo(
  destDir: string,
  env: Record<string, string | undefined>,
  seeded = false,
): void {
  if (!seeded) {
    if (emptyTpl === null) {
      const dir = join(rootDir(), "empty");
      mkdirSync(dir, { recursive: true });
      runGit(dir, ["init", "-q", "-b", "main"], env);
      runGit(dir, ["config", "maintenance.auto", "false"], env);
      emptyTpl = dir;
    }
    cpSync(emptyTpl, destDir, { recursive: true });
    return;
  }
  if (seededEmptyTpl === null) {
    const dir = join(rootDir(), "empty-seeded");
    mkdirSync(dir, { recursive: true });
    runGit(dir, ["init", "-q", "-b", "main"], env);
    runGit(dir, ["config", "maintenance.auto", "false"], env);
    runGit(
      dir,
      [
        "-c",
        "user.name=Probe",
        "-c",
        "user.email=probe@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "seed",
      ],
      env,
    );
    seededEmptyTpl = dir;
  }
  cpSync(seededEmptyTpl, destDir, { recursive: true });
}

function patchGitConfigPath(
  repoDir: string,
  fromPath: string,
  toPath: string,
): void {
  const cfgPath = join(repoDir, ".git", "config");
  const raw = readFileSync(cfgPath, "utf8");
  const fromNorm = fromPath.replaceAll("\\", "/");
  const toNorm = toPath.replaceAll("\\", "/");
  const updated = raw.replaceAll(fromPath, toPath).replaceAll(fromNorm, toNorm);
  writeFileSync(cfgPath, updated);
}

/**
 * Copy a bare `origin` + tracking working tree (`main` tracking `origin/main`)
 * with zero per-call git forks.
 */
export function copyTrackedTree(
  treeDir: string,
  originDir: string,
  env: Record<string, string>,
): void {
  if (trackedTpl === null) {
    const origin = join(rootDir(), "tracked-origin");
    const tree = join(rootDir(), "tracked-tree");
    copyScratchClean(tree, env);
    runGit(rootDir(), ["init", "-q", "--bare", origin], env);
    runGit(origin, ["config", "maintenance.auto", "false"], env);
    runGit(tree, ["remote", "add", "origin", origin], env);
    runGit(tree, ["push", "-q", "-u", "origin", "main"], env);
    trackedTpl = { origin, tree };
  }
  cpSync(trackedTpl.origin, originDir, { recursive: true });
  cpSync(trackedTpl.tree, treeDir, { recursive: true });
  patchGitConfigPath(treeDir, trackedTpl.origin, originDir);
}

/**
 * Copy the bare remote (`main` + `feature`) and primary clone for
 * `attach-pr-fixtures.ts#makeClone()` with zero per-call git forks.
 */
export function copyAttachClone(
  remoteDir: string,
  primaryDir: string,
  hooksDir: string,
  realGit: string,
  env: Record<string, string>,
): { head: string } {
  if (attachTpl === null) {
    const base = join(rootDir(), "attach");
    const remote = join(base, "example", "app.git");
    const primary = join(base, "clone");
    const hooks = join(base, "no-hooks");
    mkdirSync(join(base, "example"), { recursive: true });
    const g = (cwd: string, ...args: string[]) =>
      runGit(cwd, ["-c", "commit.gpgsign=false", ...args], env, realGit);
    g(base, "init", "-q", "--bare", "-b", "main", remote);
    g(remote, "config", "maintenance.auto", "false");
    g(base, "clone", "-q", remote, primary);
    g(primary, "config", "maintenance.auto", "false");
    g(primary, "config", "core.hooksPath", hooks);
    writeFileSync(join(primary, ".git", "info", "exclude"), ".context/\n");
    writeFileSync(join(primary, "seed.txt"), "seed.txt\n");
    g(primary, "add", "-A");
    g(primary, "commit", "-qm", "seed.txt");
    g(primary, "push", "-q", "origin", "HEAD:main");
    g(primary, "switch", "-q", "-c", "feature");
    writeFileSync(join(primary, "feature.txt"), "feature.txt\n");
    g(primary, "add", "-A");
    g(primary, "commit", "-qm", "feature.txt");
    const head = g(primary, "rev-parse", "HEAD");
    g(primary, "push", "-q", "origin", "feature");
    g(primary, "switch", "-q", "main");
    g(primary, "branch", "-q", "-D", "feature");
    attachTpl = { remote, primary, hooks, head };
  }
  cpSync(attachTpl.remote, remoteDir, { recursive: true });
  cpSync(attachTpl.primary, primaryDir, { recursive: true });
  patchGitConfigPath(primaryDir, attachTpl.remote, remoteDir);
  patchGitConfigPath(primaryDir, attachTpl.hooks, hooksDir);
  return { head: attachTpl.head };
}
