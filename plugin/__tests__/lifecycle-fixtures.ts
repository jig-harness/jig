/**
 * A machine for the lifecycle verbs' tests: a scratch home, a repository
 * with a resource-collection declaration and a remote, an installed copy of
 * the plugin outside every checkout, and fakes on `PATH` for the platform
 * schedulers (`systemctl`, `crontab`, `launchctl`, which keep their jobs'
 * state in files) and the agent tools (`agent-fakes.ts`: `claude` names the
 * plugin copy it has installed, so a test can move it as a plugin update
 * does). Every command runs as a child with that home, so no test reaches
 * the real scheduler, the real `~/.local/bin` or the real machine files.
 * `runJob` runs an installed job's own command with its own environment, as
 * the scheduler starts it. A machine's root is removed when its test ends:
 * each holds several copies of the plugin, and a file's worth of them takes
 * longer to remove at once than a teardown hook may run.
 */
import { onTestFinished } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../lib/test-helpers/fake-program.ts";
import { gitEnvironment } from "../gc/git.ts";
import { readInstalledJob } from "../runtime/installed-job.ts";
import type { JobSpec } from "../runtime/job-spec.ts";
import { dump } from "../shared/yaml.ts";
import { setManifestVersion } from "../../lib/test-helpers/release-record.ts";
import { type AgentState, writeAgentFakes } from "./agent-fakes.ts";

/** The schedulers a machine of this platform can have: both of Linux's, or macOS's. */
export const SCHEDULERS =
  process.platform === "linux"
    ? (["systemd", "cron"] as const)
    : (["launchd"] as const);
export type Variant = (typeof SCHEDULERS)[number];

/** How long the git commands that set a machine up may take together. */
const SETUP_TIMEOUT = 60_000;
/** How long one `jig` command may take. */
const JIG_TIMEOUT = 60_000;
/** How long one run of an installed job may take: it can upgrade first. */
const JOB_TIMEOUT = 120_000;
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

/** A scheduler fake: each job's state is a file under `state`. */
function schedulerFake(name: string, state: string, units: string): string {
  return `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const S = ${JSON.stringify(state)};
const args = process.argv.slice(2);
appendFileSync(join(S, "calls.log"), ${JSON.stringify(name)} + " " + args.join(" ") + "\\n");
const flag = (kind, unit) => join(S, kind + "-" + unit);
if (${JSON.stringify(name)} === "systemctl") {
  const unit = args.at(-1);
  if (args[1] === "show") {
    const unitName = args[2];
    console.log("LoadState=" + (existsSync(join(${JSON.stringify(units)}, unitName)) ? "loaded" : "not-found")
      + "\\nUnitFileState=" + (existsSync(flag("enabled", unitName)) ? "enabled" : "disabled")
      + "\\nActiveState=" + (existsSync(flag("active", unitName)) ? "active" : "inactive"));
  }
  if (args[1] === "enable") { writeFileSync(flag("enabled", unit), ""); if (args.includes("--now")) writeFileSync(flag("active", unit), ""); }
  if (args[1] === "disable") { rmSync(flag("enabled", unit), { force: true }); rmSync(flag("active", unit), { force: true }); }
  if (args[1] === "start") writeFileSync(flag("active", unit), "");
}
if (${JSON.stringify(name)} === "crontab") {
  const table = join(S, "crontab");
  if (args[0] === "-l") {
    if (!existsSync(table)) { console.error("no crontab for user"); process.exit(1); }
    process.stdout.write(readFileSync(table, "utf8"));
  } else writeFileSync(table, await Bun.stdin.text());
}
if (${JSON.stringify(name)} === "launchctl") {
  const label = (target) => basename(target).replace(/\\.plist$/, "");
  if (args[0] === "print") process.exit(existsSync(flag("loaded", label(args[1]))) ? 0 : 113);
  if (args[0] === "bootstrap") writeFileSync(flag("loaded", label(args[2])), "");
  if (args[0] === "bootout") rmSync(flag("loaded", label(args[1])), { force: true });
}
`;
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
  variant: Variant;
  /** Where the fakes keep the schedulers' state. */
  state: string;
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
  /** Whether the scheduler holds the job named `name` (`jig-gc`). */
  hasJob(name: string): boolean;
  /** The text that holds the job's command: its systemd service, its launchd job or its crontab line. */
  jobText(name: string): string;
  /** Runs the installed job `name` as its scheduler starts it: its own command and environment; `env` adds to them. */
  runJob(name: string, env?: NodeJS.ProcessEnv): Run;
  /** Starts the installed job `name` as `runJob` runs it, resolving when it ends, so two can run at once. */
  startJob(name: string, env?: NodeJS.ProcessEnv): Promise<Run>;
}

/** A fresh machine for the running test, removed when that test ends. */
export function machine(variant: Variant): Machine {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jig-lifecycle-")));
  onTestFinished(() => removeMachine(root), REMOVAL_TIMEOUT);
  const home = join(root, "home");
  const repo = join(root, "repo");
  const state = join(root, "scheduler");
  const bin = join(root, "bin");
  for (const dir of [home, repo, state, bin]) mkdirSync(dir);
  const units = join(home, ".config", "systemd", "user");
  const runtime = join(root, "runtime");
  mkdirSync(join(runtime, "systemd"), { recursive: true });
  if (variant === "systemd")
    writeFileSync(join(runtime, "systemd", "private"), "");
  const env: NodeJS.ProcessEnv = {
    ...gitEnvironment(),
    HOME: home,
    USERPROFILE: home,
    JIG_HOME: join(home, ".jig"),
    XDG_RUNTIME_DIR: runtime,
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
    JIG_LAUNCHER_ROLE: undefined,
    JIG_SCHEDULED_UPGRADE: undefined,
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
  for (const name of ["systemctl", "crontab", "launchctl"])
    writeFakeProgram(join(bin, name), schedulerFake(name, state, units));
  const jobFiles = (name: string): Record<string, string | null> => {
    const read = (path: string) =>
      existsSync(path) ? readFileSync(path, "utf8") : null;
    if (variant === "cron") return { crontab: read(join(state, "crontab")) };
    if (variant === "systemd")
      return Object.fromEntries(
        [`${name}.service`, `${name}.timer`].map((unit) => [
          join(units, unit),
          read(join(units, unit)),
        ]),
      );
    return { [jobFile(name)]: read(jobFile(name)) };
  };
  /** The installed job's command and the environment its scheduler gives it. */
  const installedJob = (name: string) => {
    const job = readInstalledJob({
      scheduler: variant,
      spec: { name } as JobSpec,
      files: jobFiles(name),
      launcher: {},
      enabled: true,
      active: true,
    });
    if (job === null) throw new Error(`no installed job ${name}`);
    return { command: job.command, jobEnv: { ...env, ...job.env } };
  };
  const jobFile = (name: string) =>
    variant === "systemd"
      ? join(units, `${name}.timer`)
      : join(
          home,
          "Library",
          "LaunchAgents",
          `dev.${name.replace("-", ".")}.plist`,
        );
  return {
    root,
    home,
    repo,
    plugin,
    env,
    variant,
    state,
    jig: (args, extra = {}) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(plugin, "gc", "bunfig.toml")}`,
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
    hasJob: (name) =>
      variant === "cron"
        ? existsSync(join(state, "crontab")) &&
          readFileSync(join(state, "crontab"), "utf8").includes(`# ${name}\n`)
        : existsSync(jobFile(name)),
    jobText: (name) =>
      variant === "cron"
        ? (readFileSync(join(state, "crontab"), "utf8")
            .split("\n")
            .find((line) => line.endsWith(`# ${name}`)) ?? "")
        : readFileSync(
            variant === "systemd"
              ? join(units, `${name}.service`)
              : jobFile(name),
            "utf8",
          ),
    runJob: (name, extra = {}) => {
      const { command, jobEnv } = installedJob(name);
      return Bun.spawnSync(command, {
        cwd: home,
        env: { ...jobEnv, ...extra },
        stdout: "pipe",
        stderr: "pipe",
        timeout: JOB_TIMEOUT,
      });
    },
    startJob: async (name, extra = {}) => {
      const { command, jobEnv } = installedJob(name);
      const child = Bun.spawn(command, {
        cwd: home,
        env: { ...jobEnv, ...extra },
        stdout: "pipe",
        stderr: "pipe",
        timeout: JOB_TIMEOUT,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).arrayBuffer(),
        child.exited,
      ]);
      return {
        exitCode,
        stdout: Buffer.from(stdout),
        stderr: Buffer.from(stderr),
      };
    },
  };
}
