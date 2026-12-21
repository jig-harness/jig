/**
 * The drive-pr suite's repository left with a multi-commit cherry-pick still
 * open. Built under the suite's scratch root (`tmpRoot`), so
 * `useDrivePrSuite()` must be active.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitCleanEnv, tmpRoot } from "./drive-pr-harness.ts";

/**
 * A repo whose two-commit cherry-pick stopped on a conflict at its first
 * commit, which was resolved and concluded with a bare `git commit`: that
 * removes `CHERRY_PICK_HEAD`, but `sequencer/todo` still lists the second
 * commit, and `git status --porcelain` reports empty.
 */
export function makeStalledSequencerRepo(name: string): {
  dir: string;
  head: string;
} {
  const dir = join(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  const env = gitCleanEnv();
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "drive-pr probe");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(dir, "f.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base", "--no-verify");
  git("checkout", "-q", "-b", "other");
  writeFileSync(join(dir, "f.txt"), "other\n");
  git("commit", "-qam", "other", "--no-verify");
  writeFileSync(join(dir, "g.txt"), "still to apply\n");
  git("add", "-A");
  git("commit", "-qm", "other follow-up", "--no-verify");
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "f.txt"), "mainline\n");
  git("commit", "-qam", "mainline", "--no-verify");
  git("cherry-pick", "main..other");
  writeFileSync(join(dir, "f.txt"), "resolved\n");
  git("add", "f.txt");
  git("commit", "-q", "--no-edit", "--no-verify");
  const head = git("rev-parse", "HEAD").stdout.toString().trim();
  return { dir, head };
}
