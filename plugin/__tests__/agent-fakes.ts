/**
 * Stand-ins for the agent tools, `claude` and `codex`, for the lifecycle
 * tests: each logs its arguments and keeps the plugin it has installed in a
 * state file, so a test can say what the release channel offers next
 * (`newest`) and see an upgrade take each tool there. Each answers the
 * commands the plugin runs (`--version`, `plugin list --json`,
 * `plugin marketplace list --json`, and the update and install commands) and
 * refuses any other with exit 2. `claude plugin list --json` names the plugin
 * copy it holds, which is what the launcher runs. A test can register a
 * tool's marketplace elsewhere (`marketplace`: a pin, a local folder), have
 * Claude Code load the plugin in place (`readFromFolder`), or make the tool's
 * update commands fail with a message (`fail`). Claude Code's project- and
 * local-scope installs are read from its own install record
 * (`installed_plugins.json` in its configuration directory), as the real tool
 * keeps them, and `plugin update jig@jig --scope project` updates, as Claude
 * Code does, the first record of the repository the directory it runs in
 * belongs to (the directory's own outside a git checkout), or the one a test
 * names (`scopedUpdateRedirect`); with `--json` it prints a result line
 * naming the directory it updated.
 *
 * Each tool also keeps its `jig` marketplace as a git clone beside the state
 * file, holding what the channel has offered it (`release-record.ts`): the
 * release it starts with, which `writeAgentFakes` records, and each release
 * its marketplace update takes, which the fake records when it runs that
 * command. The clone records a release as it was when it was offered, so a
 * copy a test changes afterwards no longer matches it, as on a real machine.
 * The default marketplace entry names the clone (`installLocation` for Claude
 * Code, `root` for Codex); a test's own `marketplace` entry is printed as
 * given.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFakeProgram } from "../../lib/test-helpers/fake-program.ts";
import {
  copyClone,
  recordRelease,
} from "../../lib/test-helpers/release-record.ts";

const RELEASE_RECORD = resolve(
  import.meta.dir,
  "../../lib/test-helpers/release-record.ts",
);

const SOURCE = "https://github.com/jig-harness/jig.git";

export interface Release {
  version: string;
  /** The plugin copy that release installs. */
  path: string;
}

/** One tool's install, and what a test changed about it. */
export type ToolState = Release & {
  enabled: boolean;
  snapshot: Release;
  /** The marketplace entry `plugin marketplace list --json` prints, in place of the stable channel's. */
  marketplace?: Record<string, unknown>;
  /** Claude Code only: the folder the plugin is loaded from in place. */
  readFromFolder?: string;
  /** The update installs the copy at this path in place of the release's own: a copy changed after the channel recorded the release. */
  installsAs?: string;
  /** The message an update command fails with, exiting 1. */
  fail?: string;
  /** Claude Code reports the scoped update done without moving the install's record. */
  scopedUpdateNoop?: boolean;
  /** Claude Code's scoped update refreshes the install for this directory, wherever it runs. */
  scopedUpdateRedirect?: string;
  /** Claude Code's scoped update has no `--json` option, as before it had one. */
  scopedUpdateNoJson?: boolean;
  /** Another upgrade replaces the commit of the install for this directory while a scoped update runs. */
  scopedUpdateSwapsCommitOf?: string;
};

/** What the channel offers next, and what each tool has installed and refreshed. */
export interface AgentState {
  newest: Release;
  claude: ToolState;
  codex: ToolState;
}

const CLAUDE = `
const record = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "plugins", "installed_plugins.json");
const stored = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : { version: 2, plugins: {} };
const scoped = (stored.plugins["jig@jig"] ?? []).filter((entry) => entry.scope !== "user");
const scopeUpdate = /^plugin update jig@jig --scope (project|local)( --json)?$/.exec(line);
function commonDir(dir) {
  const out = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: dir, encoding: "utf8", timeout: 30000 });
  return out.status === 0 ? realpathSync(resolve(dir, out.stdout.trim())) : null;
}
if (line === "--version") console.log("2.1.300 (Claude Code)");
else if (line === "plugin list --json")
  console.log(JSON.stringify([{ id: "jig@jig", scope: "user", version: tool.version, enabled: tool.enabled, installPath: tool.path, ...(tool.readFromFolder ? { readFromFolder: tool.readFromFolder } : {}) }, ...scoped.map((entry) => ({ id: "jig@jig", scope: entry.scope, version: entry.version, enabled: true, installPath: entry.installPath, projectPath: entry.projectPath }))]));
else if (line === "plugin marketplace list --json")
  console.log(JSON.stringify([{ installLocation: CLONE, ...(tool.marketplace ?? { name: "jig", source: "git", url: SOURCE, ref: "stable" }) }]));
else if (line === "plugin marketplace update jig") { failing(); offer(state.newest); tool.snapshot = state.newest; }
else if (line === "plugin update jig@jig --scope user") { failing(); Object.assign(tool, tool.snapshot, tool.installsAs ? { path: tool.installsAs } : {}); }
else if (scopeUpdate) {
  failing();
  if (scopeUpdate[2] && tool.scopedUpdateNoJson) { console.error("error: unknown option '--json'"); process.exit(1); }
  const here = realpathSync(process.cwd());
  const ofScope = scoped.filter((e) => e.scope === scopeUpdate[1] && existsSync(e.projectPath));
  // As Claude Code does: the first record of the repository the directory is in, else the directory's own.
  const repo = commonDir(here);
  const entry = tool.scopedUpdateRedirect
    ? ofScope.find((e) => e.projectPath === tool.scopedUpdateRedirect)
    : ofScope.find((e) => (repo !== null ? commonDir(e.projectPath) === repo : realpathSync(e.projectPath) === here));
  if (!entry) { console.error("no " + scopeUpdate[1] + "-scope install for " + here); process.exit(1); }
  const old = entry.version;
  if (!tool.scopedUpdateNoop)
    Object.assign(entry, { version: tool.snapshot.version, installPath: tool.snapshot.path });
  if (tool.scopedUpdateSwapsCommitOf)
    for (const other of scoped)
      if (other.projectPath === tool.scopedUpdateSwapsCommitOf) other.gitCommitSha = "commit-of-another-upgrade";
  writeFileSync(record, JSON.stringify(stored, null, 2));
  if (scopeUpdate[2])
    console.log(JSON.stringify({ command: "update", outcome: "ok", pluginId: "jig@jig", scope: scopeUpdate[1], oldVersion: old, newVersion: tool.snapshot.version, message: old === tool.snapshot.version ? "jig is already at the latest version (" + old + ")." : "updated from " + old + " to " + tool.snapshot.version + " for scope " + scopeUpdate[1] + " (" + entry.projectPath + ")" }));
}
else refuse();
`;

const CODEX = `
if (line === "--version") console.log("codex-cli 0.159.0");
else if (line === "plugin list --json")
  console.log(JSON.stringify({ installed: [{ pluginId: "jig@jig", version: tool.version, enabled: tool.enabled }] }));
else if (line === "plugin marketplace list --json")
  console.log(JSON.stringify({ marketplaces: [{ root: CLONE, ...(tool.marketplace ?? { name: "jig", marketplaceSource: { sourceType: "git", source: SOURCE } }) }] }));
else if (line === "plugin marketplace upgrade jig") { failing(); offer(state.newest); tool.snapshot = state.newest; }
else if (line === "plugin add jig@jig") { failing(); Object.assign(tool, tool.snapshot, tool.installsAs ? { path: tool.installsAs } : {}); }
else refuse();
`;

function fakeSource(name: "claude" | "codex", state: string, log: string) {
  const clone = cloneOf(state, name);
  return `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { copyClone, recordRelease } from ${JSON.stringify(RELEASE_RECORD)};
const SOURCE = ${JSON.stringify(SOURCE)};
const CLONE = ${JSON.stringify(clone)};
const line = process.argv.slice(2).join(" ");
appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + " " + line + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
const tool = state[${JSON.stringify(name)}];
function refuse() {
  console.error("unexpected: " + line);
  process.exit(2);
}
// Records a release the channel offers in the marketplace clone, once; fakes
// that start together take turns.
function offer(release) {
  if (!existsSync(join(release.path, ".claude-plugin", "plugin.json"))) return;
  const lock = CLONE + ".lock";
  const deadline = Date.now() + 20000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() > deadline) throw new Error("fake marketplace: still waiting after 20 s for the lock " + lock);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const marker = join(CLONE, ".git", "offered-" + encodeURIComponent(release.version + "@" + release.path));
    if (!existsSync(marker)) {
      recordRelease(CLONE, release.path);
      writeFileSync(marker, "");
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
function failing() {
  if (!tool.fail) return;
  console.error(tool.fail);
  process.exit(1);
}
${name === "claude" ? CLAUDE : CODEX}
writeFileSync(${JSON.stringify(state)}, JSON.stringify(state));
`;
}

/** Each tool's marketplace clone, beside the state file. */
const cloneOf = (state: string, name: "claude" | "codex") =>
  join(dirname(state), `marketplace-${name}`);

/** The release both tools start with, recorded in their marketplace clones as it is now. */
function recordInitial(options: { state: string; installed: Release }): void {
  const { installed } = options;
  if (!existsSync(join(installed.path, ".claude-plugin", "plugin.json")))
    return;
  recordRelease(cloneOf(options.state, "claude"), installed.path);
  rmSync(cloneOf(options.state, "codex"), { recursive: true, force: true });
  copyClone(cloneOf(options.state, "claude"), cloneOf(options.state, "codex"));
  for (const name of ["claude", "codex"] as const)
    writeFileSync(
      join(
        cloneOf(options.state, name),
        ".git",
        `offered-${encodeURIComponent(`${installed.version}@${installed.path}`)}`,
      ),
      "",
    );
}

/**
 * Writes `claude` and `codex` into `bin`, each with `installed` on the
 * channel's newest release, and Codex's configuration (under `home`) naming
 * the channel its marketplace follows.
 */
export function writeAgentFakes(options: {
  bin: string;
  home: string;
  state: string;
  log: string;
  installed: Release;
}): {
  read(): AgentState;
  update(change: (state: AgentState) => void): void;
  calls(): string[];
  /** Records the plugin copy at `path`, as it is now, as a release both marketplace clones hold. */
  publish(path: string): void;
} {
  const { installed } = options;
  const initial: AgentState = {
    newest: installed,
    claude: { ...installed, enabled: true, snapshot: installed },
    codex: { ...installed, enabled: true, snapshot: installed },
  };
  writeFileSync(options.state, JSON.stringify(initial));
  writeFileSync(options.log, "");
  recordInitial(options);
  for (const name of ["claude", "codex"] as const)
    writeFakeProgram(
      join(options.bin, name),
      fakeSource(name, options.state, options.log),
    );
  const codexHome = join(options.home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    join(codexHome, "config.toml"),
    `[marketplaces.jig]\nsource_type = "git"\nsource = "${SOURCE}"\nref = "stable"\n`,
  );
  const read = (): AgentState =>
    JSON.parse(readFileSync(options.state, "utf8"));
  return {
    read,
    update: (change) => {
      const state = read();
      change(state);
      writeFileSync(options.state, JSON.stringify(state));
    },
    calls: () => readFileSync(options.log, "utf8").split("\n").filter(Boolean),
    publish: (path) => {
      for (const name of ["claude", "codex"] as const)
        recordRelease(cloneOf(options.state, name), path);
    },
  };
}
