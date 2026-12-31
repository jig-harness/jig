import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";

export function gitIn(
  args: string[],
  date: string | undefined,
  cwd: string,
): string {
  const env = {
    ...withoutLeakyGitEnv(),
    ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
  };
  const result = spawnSync("git", args, { cwd, env });
  expectSpawnExit(
    {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    },
    0,
    `git ${args.join(" ")}`,
  );
  return result.stdout.trim();
}

export function writeIn(dir: string, path: string, content: string): void {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

export function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  gitIn(["init", "-q", "-b", "main"], undefined, dir);
  gitIn(["config", "user.name", "Test"], undefined, dir);
  gitIn(["config", "user.email", "test@example.com"], undefined, dir);
}

export function commitIn(dir: string, message: string, date: string): string {
  gitIn(["add", "-A"], undefined, dir);
  gitIn(["commit", "-q", "-m", message], date, dir);
  return gitIn(["rev-parse", "HEAD"], undefined, dir);
}

export const CUT = parseMs("2026-03-01T00:00:00Z");

export function runStudy(
  repo: string,
  args: string[] = [],
  env = withoutLeakyGitEnv(),
  timeout = 15_000,
) {
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dir, "study.ts"),
      "--repo",
      repo,
      "--until",
      isoFromMs(CUT),
      ...(args.includes("--text")
        ? args.filter((arg) => arg !== "--text")
        : ["--json", ...args]),
    ],
    { env, timeout },
  );
  return {
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
