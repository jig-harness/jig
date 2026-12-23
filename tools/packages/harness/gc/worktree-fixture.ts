import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import type { ProcessWorktreeOwner } from "../../../../packages/harness/src/shared/process-worktree-owner.ts";
import { harnessEnv } from "./harness-env.ts";
import { gitEnvironment } from "../../../../packages/harness/src/gc/git.ts";

export const FIXTURE_REMOTE = "fakeforge:acme/app.git";

/** Give owner-record tests a stable Linux holder scan independent of the test host. */
export function writeHolderProbe(bin: string, unreadableHolder = false): void {
  if (process.platform !== "linux") return;
  const listing =
    "/proc/1\\t/\\n" + (unreadableHolder ? "hidden /proc/4242\\n" : "");
  const status =
    "==self==\\nNStgid:\\t9\\n==rc:0==\\n" +
    (unreadableHolder ? "==pid:4242==\\nNStgid:\\t4242\\t1\\n==rc:0==\\n" : "");
  const mounts =
    "==self==\\n2 1 8:1 / /\\n==rc:0==\\n" +
    (unreadableHolder ? "==pid:4242==\\n==rc:2==\\n" : "");
  writeFakeProgram(
    join(bin, "sh"),
    `#!/bin/sh
case "$2" in
  *"exec find"*) printf '${listing}' ;;
  *read_proc_status*) printf '${status}' ;;
  *read_mounts*) printf '${mounts}' ;;
  *) exec /bin/sh "$@" ;;
esac
`,
  );
}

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
  return { repo, user, bin, env, command, writeWorktreeOwner };
}
