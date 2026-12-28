import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { shellQuote } from "../../../../plugin/shared/cli.ts";
import type { ProcessWorktreeOwner } from "../../../../packages/harness/src/shared/process-worktree-owner.ts";
import { harnessEnv } from "./harness-env.ts";
import { gitEnvironment } from "../../../../packages/harness/src/gc/git.ts";

export const FIXTURE_REMOTE = "fakeforge:acme/app.git";

/** A checkout's owner record, as `process-worktree-owner.ts` reads it from the Git directory `admin`. */
function writeWorktreeOwner(admin: string, owner: ProcessWorktreeOwner): void {
  writeFileSync(
    join(admin, "jig-process-owner.json"),
    `${JSON.stringify(owner)}\n`,
  );
}

/** The common local repository and fake forge that worktree fixtures use. */
export function setupWorktreeFixture(root: string) {
  const repo = join(root, "repo");
  const user = join(root, "home");
  const bin = join(root, "bin");
  const bareRepository = join(root, "forge", "acme", "app.git");
  for (const dir of [repo, user, bin, join(root, "forge", "acme")])
    mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = harnessEnv({
    ...gitEnvironment(),
    HOME: user,
    USERPROFILE: user,
    JIG_HOME: join(user, ".jig"),
    JIG_USER_LAYER: undefined,
    JIG_CONSUMER_ROOT: undefined,
    JIG_GC_HEAVY_LOCK: undefined,
    RESOURCE_LOCK_BYPASS: "1",
    ORCA_CLI_COMMAND: undefined,
    ORCA_CLI_BIN_DIR: undefined,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
  });
  const command = (args: string[], cwd = repo): string => {
    const result = Bun.spawnSync(args, {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(result, 0);
    return result.stdout.toString().trim();
  };
  const ssh = join(bin, "fake-ssh");
  writeFileSync(
    ssh,
    `#!/bin/sh\nfor last; do :; done\ncd ${JSON.stringify(join(root, "forge"))} && exec sh -c "$last"\n`,
  );
  chmodSync(ssh, 0o755);
  /**
   * Writes the fake `sh` that answers the working-directory probe from a
   * process listing and error output the fixture chooses, so the holder scan
   * never reads the other processes on this machine, and hands every other
   * command to the real shell. On a host without `/proc`, the probe runs
   * `lsof` instead, so the fake hands the probe over as well.
   */
  const holderScan = (
    options: { listing?: string; errors?: string; status?: number } = {},
  ): void => {
    const listing = options.listing ?? "/proc/1\t/\n";
    const errors = options.errors ?? "";
    const status = options.status ?? (errors === "" ? 0 : 1);
    writeFakeProgram(
      join(bin, "sh"),
      `#!/bin/sh
case "$2" in
  *"exec find"*)
    if [ -e /proc/self/cwd ]; then
      printf '%s' ${shellQuote(listing)}
      printf '%s' ${shellQuote(errors)} >&2
      exit ${status}
    fi
    ;;
esac
exec /bin/sh "$@"
`,
    );
  };
  command(["git", "init", "--bare", bareRepository]);
  command(["git", "init", "--initial-branch=main"]);
  command(["git", "config", "user.email", "test@example.invalid"]);
  command(["git", "config", "user.name", "Test"]);
  command(["git", "config", "core.sshCommand", ssh]);
  // Keep the forge identity for reads and make fixture pushes visibly local.
  command([
    "git",
    "config",
    `url.${bareRepository}.pushInsteadOf`,
    FIXTURE_REMOTE,
  ]);
  holderScan();
  return { repo, user, bin, env, command, writeWorktreeOwner, holderScan };
}
