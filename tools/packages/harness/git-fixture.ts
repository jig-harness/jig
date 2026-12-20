// Scope: a real git repository for the harness suites: the unshimmed git
// program run with no configuration of the person's, whose exit is asserted.
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";

export const GIT = requireUnshimmedGit();

/** Runs git in `cwd` and returns its standard output, trimmed; any other exit than 0 fails the test. */
export function git(
  cwd: string,
  args: readonly string[],
  input?: string | Buffer,
): string {
  const ran = Bun.spawnSync([GIT, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    ...(input === undefined ? {} : { stdin: Buffer.from(input) }),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(
    { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr },
    0,
    `git ${args[0] ?? ""}`,
  );
  return ran.stdout.toString().trim();
}
