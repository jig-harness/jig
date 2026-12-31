// Scope: machines for the `jig` command's suites: a private home, a copy of the
// tested plugin, an agent program that lists its plugins from a file, a
// scheduler kept in a file, and an install of the suite's release into it. The
// compiled program runs every command; nothing is read from the checkout.
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { InstallationRecord } from "../../../packages/harness/src/record.ts";
import {
  FORGE_HOST,
  homeEnv,
  type Ran,
  runProgram,
  type Suite,
} from "./suite.ts";
import { buildName } from "./release.ts";

/** The version the fake agent reports for the plugin. */
export const LISTED_VERSION = "1.0.0";

export interface Machine {
  readonly home: string;
  readonly jigHome: string;
  readonly codexHome: string;
  readonly env: Record<string, string>;
  /** The copy of the tested plugin this machine records. */
  readonly plugin: string;
  /** The agent program the record pins; it prints `list.json` for `plugin list`. */
  readonly agent: string;
  readonly list: string;
  readonly crontab: string;
  readonly repo: string;
  /** A directory outside every repository to run from. */
  readonly work: string;
  readonly bun: string;
  readonly command: string;
  readonly record: () => InstallationRecord;
  readonly recordFile: string;
}

/** The plugin list a Codex that loads `directory` for version `version` prints. */
export const codexList = (version: string, enabled = true): string =>
  JSON.stringify({
    installed: [{ pluginId: "jig@jig", version, enabled }],
  });

/** Makes `<codex home>/plugins/cache/jig/jig/<version>` a link to `target`. */
export function loads(m: Machine, version: string, target: string): void {
  const folder = join(m.codexHome, "plugins", "cache", "jig", "jig");
  mkdirSync(folder, { recursive: true });
  symlinkSync(target, join(folder, version));
}

/** A machine that has installed nothing yet. */
export function makeMachine(suite: Suite, name: string): Machine {
  const root = join(suite.scratch, "machines", name);
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const bin = join(root, "bin");
  const runtime = join(root, "runtime");
  const agentDir = join(root, "agent");
  const repo = join(root, "repo");
  for (const dir of [home, codexHome, bin, runtime, agentDir, repo])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  const plugin = join(root, "plugin");
  cpSync(suite.pluginRoot, plugin, { recursive: true });
  const list = join(agentDir, "list.json");
  writeFileSync(list, codexList(LISTED_VERSION));
  const agent = join(agentDir, "codex");
  writeFileSync(
    agent,
    `#!/bin/sh\ncase "$1" in plugin) cat '${list}' ;; *) echo codex ;; esac\n`,
  );
  chmodSync(agent, 0o755);
  const crontab = join(root, "crontab");
  const scheduler = join(bin, "crontab");
  writeFileSync(
    scheduler,
    `#!/bin/sh\nif [ "$1" = "-l" ]; then [ -f '${crontab}' ] && cat '${crontab}' || { echo "no crontab for user" >&2; exit 1; }; else cat > '${crontab}'; fi\n`,
  );
  chmodSync(scheduler, 0o755);
  const work = join(root, "work");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const jigHome = join(home, ".jig");
  const recordFile = join(jigHome, "harness", "installation.json");
  const machine: Machine = {
    home,
    jigHome,
    codexHome,
    env: homeEnv(suite, home, {
      CODEX_HOME: codexHome,
      PATH: [bin, dirname(suite.git), "/usr/bin", "/bin"].join(delimiter),
      XDG_RUNTIME_DIR: runtime,
    }),
    plugin,
    agent,
    list,
    crontab,
    repo,
    work,
    bun: realpathSync(process.execPath),
    command: join(home, ".local", "bin", "jig"),
    recordFile,
    record: () => JSON.parse(readFileSync(recordFile, "utf8")),
  };
  loads(machine, LISTED_VERSION, plugin);
  return machine;
}

/** The arguments that install `release` for `m`. */
export const installFor = (
  suite: Suite,
  m: Machine,
  release: string,
  extra: readonly string[] = [],
): string[] => [
  "install",
  "--release",
  release,
  "--trust-key",
  join(release, "release.pub"),
  "--git",
  suite.git,
  "--tool",
  `codex=${m.plugin},${m.agent}`,
  "--forge",
  `${FORGE_HOST}=${suite.forge.apiBase}`,
  ...extra,
];

/** Runs `program` with `args` as `m`'s user, in the suite's checkout. */
export const runAs = (
  suite: Suite,
  m: Machine,
  program: string,
  args: readonly string[],
  extra: Record<string, string> = {},
  cwd: string = suite.checkout,
): Promise<Ran> =>
  runProgram(program, args, {
    cwd,
    env: { ...m.env, ...extra },
  });

/** Installs `release` with the release's own program, writing the `jig` command with the real Bun. */
export async function installMachine(
  suite: Suite,
  m: Machine,
  release: string = suite.release,
  extra: readonly string[] = ["--bun", m.bun],
): Promise<void> {
  const ran = await runAs(
    suite,
    m,
    join(release, buildName()),
    installFor(suite, m, release, extra),
  );
  expectSpawnExit(ran, 0, `installing into ${m.home}`);
}

/** The installed harness program. */
export const programOf = (m: Machine): string => m.record().harness.path;

/** Makes the fake scheduler hold the daily job, scheduled by the installed program or through `program`. */
export async function scheduleJob(
  m: Machine,
  program: string = programOf(m),
): Promise<void> {
  const git = (args: string[]) =>
    expectSpawnExit(
      Bun.spawnSync(["git", ...args], {
        cwd: m.repo,
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
    );
  git(["init", "-q", "-b", "main"]);
  mkdirSync(join(m.repo, ".config"));
  writeFileSync(
    join(m.repo, ".config", "jig.yaml"),
    "gc: {kinds: [tool-state]}\n",
  );
  git(["add", ".config/jig.yaml"]);
  git(["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-q", "-m", "x"]);
  git(["remote", "add", "origin", m.repo]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const ran = await runProgram(
    program,
    ["gc", "install", "--yes", "--repo", m.repo],
    { cwd: m.repo, env: m.env },
  );
  expectSpawnExit(ran, 0, "scheduling the gc job");
}
