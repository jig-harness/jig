import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { harnessEnv } from "./harness-env.ts";
import { gitEnvironment } from "../../../../packages/harness/src/gc/git.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";

export const script = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/main.ts",
);

/** The program a previewed `jig gc install` schedules: the driver below stands in for the installed harness record. */
const driver = resolve(import.meta.dir, "gc-install-driver.ts");

export function setup() {
  const root = mkdtempSync(join(tmpdir(), "gc-integration-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const user = join(root, "home");
  mkdirSync(user);
  const env: NodeJS.ProcessEnv = harnessEnv({
    ...gitEnvironment(),
    HOME: user,
    USERPROFILE: user,
    JIG_HOME: join(user, ".jig"),
    JIG_USER_LAYER: undefined,
    JIG_CONSUMER_ROOT: undefined,
    JIG_GC_HEAVY_LOCK: undefined,
    RESOURCE_LOCK_BYPASS: "1",
    DRIVE_PR_STATE_DIR: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
    CODEX_HOME: undefined,
  });
  const command = (args: string[]) => {
    const result = Bun.spawnSync(args, {
      cwd: repo,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    });
    expectSpawnExit(result, 0);
    return result.stdout.toString().trim();
  };
  command(["git", "init", "--initial-branch=main"]);
  command(["git", "config", "user.email", "test@example.invalid"]);
  command(["git", "config", "user.name", "Test"]);
  mkdirSync(join(repo, ".config"));
  const declaration = {
    kinds: ["scratch"],
    worktree_roots: [],
    scratch_prefixes: [join(root, "scratch-")],
    regenerable_paths: [],
  };
  writeFileSync(join(repo, ".config/jig.yaml"), dump({ gc: declaration }));
  command(["git", "add", "."]);
  command(["git", "commit", "-m", "fixture"]);
  const remote = join(root, "remote.git");
  command(["git", "clone", "--bare", repo, remote]);
  command(["git", "remote", "add", "origin", remote]);
  command([
    "git",
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  const homeFile = join(user, ".jig", "jig.yaml");
  mkdirSync(join(user, ".jig"));
  const machine = {
    repositories: [
      {
        path: repo,
        remote: "origin",
        remote_url: remote,
        base_branch: "main",
        bounds: declaration,
      },
    ],
  };
  writeFileSync(homeFile, dump({ gc: machine }));
  return { root, repo, user, env, declaration, command, homeFile, machine };
}
export function run(f: ReturnType<typeof setup>, args: string[]) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", script, "gc", ...args],
    {
      cwd: f.repo,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    },
  );
}

/**
 * `jig gc install` with the program it schedules named: the run is the
 * harness's own `gc` command, given a stand-in for the installed harness
 * (a real installation is built and signed by the harness's installation
 * tests). The returned path is that program.
 */
export function runInstall(f: ReturnType<typeof setup>, args: string[]) {
  const program = join(f.root, "installed-harness");
  writeFileSync(program, "");
  return {
    program,
    result: Bun.spawnSync(
      [process.execPath, "--no-env-file", driver, ...args],
      {
        cwd: f.repo,
        env: { ...f.env, JIG_TEST_PROGRAM: program },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30000,
      },
    ),
  };
}
