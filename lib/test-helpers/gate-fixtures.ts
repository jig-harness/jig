import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withoutLeakyGitEnv } from "../../plugin/shared/guarded-git-spawn.ts";
import { expectSpawnExit } from "./expect-spawn-exit.ts";

export function git(root: string, ...args: string[]): string {
  const child = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "-C",
      root,
      ...args,
    ],
    { env: withoutLeakyGitEnv(), stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(child, 0, `git ${args.join(" ")}`);
  return child.stdout.toString();
}

export function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
