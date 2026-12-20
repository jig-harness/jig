/**
 * A machine for the lifecycle verbs' tests: a scratch home, a repository with
 * a remote, an installed copy of the plugin outside every checkout, and fakes
 * on `PATH` for the agent tools (`agent-fakes.ts`: `claude` names the plugin
 * copy it has installed, so a test can move it as a plugin update does).
 * Every command runs as a child with that home, so no test reaches the real
 * `~/.local/bin` or the real machine files. A machine's root is removed when
 * its test ends: each holds several copies of the plugin, and a file's worth
 * of them takes longer to remove at once than a teardown hook may run.
 */
import { onTestFinished } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { gitEnvironment } from "../../packages/harness/src/gc/git.ts";
import { dump } from "../shared/yaml.ts";
import { setManifestVersion } from "../../lib/test-helpers/release-record.ts";
import { type AgentState, writeAgentFakes } from "./agent-fakes.ts";

/** How long the git commands that set a machine up may take together. */
const SETUP_TIMEOUT = 60_000;
/** How long one `jig` command may take. */
export const JIG_TIMEOUT = 60_000;
/** How long removing one machine's root may take. */
const REMOVAL_TIMEOUT = 120_000;

/**
 * The time limit of a test that sets up one machine and runs `jigs` commands
 * on it: what its children may take together, so a loaded host never ends the
 * test while a child is still within its own limit.
 */
export const jigTestTimeout = (jigs: number): number =>
  SETUP_TIMEOUT + jigs * JIG_TIMEOUT;

/** Removes a machine's root, and fails its test when anything is left. */
function removeMachine(root: string): void {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  if (existsSync(root)) throw new Error(`${root} outlived its test`);
}

/** A finished child's exit code and output. */
export interface Run {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface Machine {
  root: string;
  home: string;
  repo: string;
  /** The installed plugin copy, outside every checkout. */
  plugin: string;
  env: NodeJS.ProcessEnv;
  /** Runs `<plugin>/jig.ts <args>` from the repository, as an installed copy runs; `env` adds to the machine's. */
  jig(args: string[], env?: NodeJS.ProcessEnv): Run;
  /** Points the `claude` fake at another plugin copy, as a plugin update does. */
  movePlugin(directory: string): void;
  /** What the channel offers next: the release an upgrade takes each agent tool to. */
  release(version: string, path: string): void;
  /** Records the plugin copy at `directory`, as it is now, as a release the channel holds: a test that changes the installed copy on purpose calls it after. */
  publish(directory: string): void;
  /** What each agent tool fake has installed. */
  agents(): AgentState;
  /** Changes what the agent tool fakes have installed and answer (`agent-fakes.ts`). */
  agentState(change: (state: AgentState) => void): void;
  /** Each agent tool command run so far, as `<tool> <arguments>`. */
  agentCalls(): string[];
}

/** A fresh machine for the running test, removed when that test ends. */
export function machine(): Machine {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jig-lifecycle-")));
  onTestFinished(() => removeMachine(root), REMOVAL_TIMEOUT);
  const home = join(root, "home");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  for (const dir of [home, repo, bin]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    ...gitEnvironment(),
    HOME: home,
    USERPROFILE: home,
    JIG_HOME: join(home, ".jig"),
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    JIG_USER_LAYER: undefined,
    JIG_CONSUMER_ROOT: undefined,
    JIG_GC_HEAVY_LOCK: undefined,
    LOCK_TIMEOUT: undefined,
    RESOURCE_LOCK_BYPASS: "1",
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
    ORCA_CLI_COMMAND: undefined,
    ORCA_CLI_BIN_DIR: undefined,
  };
  const setupEnds = performance.now() + SETUP_TIMEOUT;
  const git = (args: string[], cwd = repo) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: Math.max(1, Math.ceil(setupEnds - performance.now())),
    });
    expectSpawnExit(result, 0, `git ${args.join(" ")}`);
  };
  git(["init", "--initial-branch=main"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);
  mkdirSync(join(repo, ".config"));
  writeFileSync(
    join(repo, ".config", "jig.yaml"),
    dump({
      gc: {
        kinds: ["scratch"],
        worktree_roots: [],
        scratch_prefixes: [join(root, "scratch-")],
      },
    }),
  );
  git(["add", "."]);
  git(["commit", "-m", "fixture"]);
  const remote = join(root, "remote.git");
  git(["clone", "--bare", repo, remote]);
  git(["remote", "add", "origin", remote]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const plugin = join(root, "installed");
  cpSync(resolve(import.meta.dir, ".."), plugin, {
    recursive: true,
    filter: (source) => !source.includes("__tests__"),
  });
  setManifestVersion(plugin, "0.2.0");
  const agents = writeAgentFakes({
    bin,
    home,
    state: join(root, "agents.json"),
    log: join(root, "agents.log"),
    installed: { version: "0.2.0", path: plugin },
  });
  return {
    root,
    home,
    repo,
    plugin,
    env,
    jig: (args, extra = {}) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(plugin, "runtime", "bunfig.toml")}`,
          join(plugin, "jig.ts"),
          ...args,
        ],
        {
          cwd: repo,
          env: { ...env, ...extra },
          stdout: "pipe",
          stderr: "pipe",
          timeout: JIG_TIMEOUT,
        },
      ),
    movePlugin: (directory) =>
      agents.update((state) => {
        state.claude.path = directory;
      }),
    release: (version, path) => {
      if (existsSync(join(path, ".claude-plugin", "plugin.json")))
        setManifestVersion(path, version);
      agents.update((state) => {
        state.newest = { version, path };
      });
    },
    publish: agents.publish,
    agents: agents.read,
    agentState: agents.update,
    agentCalls: agents.calls,
  };
}
