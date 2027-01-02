// Scope: the privileged agents' setup during a new hub's wait. It installs
// the three credentials in their private destinations, adds the source to
// hub.json and binds it, installs the signed harness for jig-agents, signs
// in gh, clones the repository, and writes the host's files whole.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { digestOf } from "../../packages/harness/src/digest.ts";
import { parseRecord } from "../../packages/harness/src/record.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import {
  defaultHarness,
  harnessNamed,
} from "../../plugin/shared/agent-harness/index.ts";
import { shellQuote } from "../../plugin/shared/cli.ts";
import { USER_CONFIG_FILE } from "../../plugin/shared/config-layers.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { load } from "../../plugin/shared/yaml.ts";
import { buildName } from "../packages/harness/release.ts";
import { type Accounts, ensureAccounts } from "./accounts.ts";
import { type DirectJobInput, resolveSetupJob } from "./agents-job.ts";
import {
  mustRun,
  type Ran,
  type RunOptions,
  type Runner,
  removeStagingFilesIn,
  runCommand,
  writeWhole,
} from "./commands.ts";
import type { AgentsJob } from "./credentials.ts";
import { matchingHarness, type WantedHarness } from "./harness-installed.ts";
import {
  clonePathOf,
  type HubInstallLayout,
  type HubInstallPaths,
  layoutWith,
  pathsOf,
  STAGING_PREFIX,
} from "./layout.ts";
import {
  agentEnvDocument,
  hasPrivateCodexAuth,
  hasUsableCodexAuth,
  readPrivate,
  settleSecrets,
  tokenOwnerOf,
  tokenPathOf,
} from "./saved.ts";
import { configureHubSource, type HubSourceRunner } from "./source.ts";
import { HubInstallError } from "./staging.ts";

const COMMIT = /^[0-9a-f]{40}$/;

export interface AgentsSetupOptions extends DirectJobInput {
  readonly layout?: Partial<HubInstallLayout>;
  readonly accounts?: Accounts;
  readonly runner?: Runner;
  readonly interactive?: (
    command: readonly string[],
    options?: RunOptions,
  ) => Ran;
  readonly agentProgram?: string;
  readonly agentPrograms?: Readonly<Record<string, string>>;
  readonly gitPath?: string;
  readonly ghPath?: string;
  readonly bun?: string;
  readonly waitMs?: number;
  readonly fetch?: typeof fetch;
}

export interface AgentsSetupResult {
  readonly installed: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly clone: string;
  readonly agent: string;
  readonly sourceChanged: boolean;
  readonly sourceBound: boolean;
}

function ensureOwnedDirectory(
  path: string,
  account: Accounts["hub"] | Accounts["agents"],
  mode: number,
): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isDirectory() ||
      existing.isSymbolicLink() ||
      existing.uid !== account.uid ||
      (existing.mode & 0o777) !== mode
    )
      throw new HubInstallError(
        `${path} must be ${account.name}'s directory (mode 0${mode.toString(8)})`,
      );
    return;
  }
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (stat !== undefined) {
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new HubInstallError(`${at} must be a directory`);
      break;
    }
    missing.push(at);
    if (at === dirname(at)) break;
  }
  mkdirSync(path, { recursive: true, mode });
  for (const dir of missing.reverse()) {
    chownSync(dir, account.uid, account.gid);
    chmodSync(dir, mode);
  }
}

function ensureWholeText(
  path: string,
  text: string,
  owner: Accounts["hub"] | Accounts["agents"],
  what: string,
  mode = 0o600,
  compare: (existing: string) => boolean = (existing) => existing === text,
  mismatchMessage = `The existing ${what} differs from this installation; refusing to replace it`,
): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isFile() ||
      existing.isSymbolicLink() ||
      existing.nlink !== 1 ||
      existing.uid !== owner.uid ||
      (existing.mode & 0o777) !== mode
    )
      throw new HubInstallError(
        `The existing ${what} must be a private file of ${owner.name} (mode 0${mode.toString(8)})`,
      );
    if (!compare(readFileSync(path, "utf8")))
      throw new HubInstallError(mismatchMessage);
    return;
  }
  writeWhole(path, text, { mode, uid: owner.uid, gid: owner.gid });
}

function agentChoices() {
  const first = defaultHarness();
  const second = harnessNamed(CODEX_NAME);
  if (second === null)
    throw new HubInstallError("The agent registry has no second tool");
  return [first, second] as const;
}

function defaultExecution(agent: string): {
  readonly model: string;
  readonly effort: "low" | "medium";
} {
  return agent === agentChoices()[0].name
    ? { model: "claude-opus-5-5", effort: "medium" }
    : { model: "gpt-6.2-sol", effort: "low" };
}

export function hostConfigDocument(input: {
  readonly installed: string;
  readonly layout: HubInstallLayout;
  readonly paths: HubInstallPaths;
  readonly repository: AgentsJob["repository"];
  readonly clone: string;
  readonly agent: string;
  readonly git: string;
  readonly gh: string;
  readonly agentProgram: string;
}): Record<string, unknown> {
  const { installed, paths, repository, clone, agent, git, gh } = input;
  const program = join(installed, "harness", buildName());
  const manifest = join(installed, "harness", "manifest.json");
  const execution = defaultExecution(agent);
  const slug = `${repository.owner}/${repository.name}`.toLowerCase();
  return {
    instance: "hub",
    state: paths.dispatcherDir,
    harness: {
      program,
      manifestDigest: digestOf(readFileSync(manifest)),
      packageDigest: digestOf(readFileSync(program)),
    },
    installation: paths.harnessInstallation,
    repositories: { [slug]: clone },
    runners: [
      {
        name: agent,
        kind: agent,
        model: execution.model,
        effort: execution.effort,
        procedure: "do-item",
        minutes: 45,
        slots: 1,
        ...(agent === agentChoices()[1].name
          ? { signIn: paths.codexHome }
          : {}),
      },
    ],
    limit: 1,
    git,
    gh,
  };
}

export function publisherConfigDocument(
  repository: AgentsJob["repository"],
  tokenFile: string,
): Record<string, unknown> {
  return {
    repositories: [`${repository.owner}/${repository.name}`.toLowerCase()],
    tokenFile,
    committer: { name: "Jig", email: "jig@users.noreply.github.com" },
  };
}

function agentEnvironment(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    LANG: process.env.LANG ?? "C.UTF-8",
  };
}

function asAgent(
  layout: HubInstallLayout,
  agents: Accounts["agents"],
  extraEnv: Record<string, string> = {},
): RunOptions {
  return {
    cwd: "/",
    uid: agents.uid,
    gid: agents.gid,
    env: { ...agentEnvironment(layout.agentsHome), ...extraEnv },
  };
}

function resolveProgram(name: string, explicit: string | undefined): string {
  if (explicit !== undefined) {
    if (!isAbsolute(explicit))
      throw new HubInstallError(`${name} must be named by an absolute path`);
    return explicit;
  }
  const found = Bun.which(name);
  if (found === null)
    throw new HubInstallError(`The program ${name} was not found`);
  return found;
}

/** Bound reads of private machine files and try them under the agents' identity. */
function readAgentFile(
  runner: Runner,
  path: string,
  execution: RunOptions,
): string | undefined {
  const limit = 1 << 20;
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const read = runner(["/usr/bin/head", "-c", String(limit + 1), "--", path], {
    ...execution,
    timeoutMs: 2_000,
  });
  return read.exitCode === 0 && Buffer.byteLength(read.stdout) <= limit
    ? read.stdout
    : undefined;
}

/** Read the old list before the harness replaces it. */
function previousDependencyDirs(
  runner: Runner,
  path: string,
  execution: RunOptions,
): readonly string[] {
  const text = readAgentFile(runner, path, execution);
  if (text === undefined) return [];
  const record = parseRecord(text);
  return record.ok ? (record.value.dependencyDirs ?? []) : [];
}

function hasCollectionRegistration(
  text: string | undefined,
  clone: string,
): boolean {
  if (text === undefined) return false;
  try {
    const config: unknown = load(text);
    return (
      isRecord(config) &&
      isRecord(config.gc) &&
      Array.isArray(config.gc.repositories) &&
      config.gc.repositories.some(
        (entry: unknown) => isRecord(entry) && entry.path === clone,
      )
    );
  } catch (error) {
    swallow(error, "could not read the agents' collection registration");
    return false;
  }
}

export function reportHarnessJobs(
  ran: Ran,
  runtime: string,
  gcCommand: string,
  registered: boolean,
): void {
  // Forward only the machine-file and job status lines. Replace the harness's
  // generic GC retry with the full command for this account and repository.
  const jobs = /^(?:jig: )?(?:jig-(?:gc|clients) job|machine files):.*$/gm;
  const errors = ran.stderr.match(jobs) ?? [];
  const status = ran.stdout.match(jobs) ?? [];
  if (errors.some((line) => line.includes("crontab is not on PATH")))
    console.log(
      "Harness job scheduler for jig-agents: no user systemd manager or crontab found.",
    );
  else if (existsSync(join(runtime, "systemd", "private")))
    console.log("Harness job scheduler for jig-agents: user systemd.");
  else if (Bun.which("crontab"))
    console.log("Harness job scheduler for jig-agents: crontab.");
  for (const line of status) console.log(line);
  for (const line of errors)
    console.error(
      line.startsWith("jig: jig-gc job:")
        ? line.replace(/; run .* gc install --yes to write it again\)$/, ")")
        : line,
    );

  const lines = [...status, ...errors];
  if (
    lines.some((line) =>
      /^(?:jig: )?jig-clients job: (?:failed|skipped)/.test(line),
    )
  )
    console.log(
      "Without a working jig-clients job, the harness has no scheduled agent client update checks.",
    );
  reportCollection(lines, gcCommand, registered);
}

function reportCollection(
  lines: readonly string[],
  command: string,
  registered: boolean,
): void {
  const foreign = lines.some((line) =>
    /^(?:jig: )?jig-gc job: skipped \(the job belongs to another Jig home\)$/.test(
      line,
    ),
  );
  const missing =
    foreign ||
    lines.some((line) =>
      /^(?:jig: )?(?:jig-gc job: (?:skipped \(not installed\)|failed)|machine files: failed)/.test(
        line,
      ),
    );
  const working = lines.some((line) =>
    /^(?:jig: )?jig-gc job: (?:unchanged|refreshed)/.test(line),
  );
  if (!missing && (!working || registered)) return;
  if (foreign)
    console.log(
      "Ask the machine owner to resolve which Jig home should own the job before running the collection command.",
    );
  if (missing)
    console.log(
      "Without a working jig-gc job, scheduled harness collection does not run. The dispatcher still cleans up eligible attempt folders.",
    );
  else
    console.log(
      "The installer could not confirm a collection registration for this clone.",
    );
  console.log(
    "The harness registers no repository collection kinds unless the repository declares gc.kinds.",
  );
  console.log(
    "Once the agents' account has a working user systemd manager or a running cron service with crontab, run this as jig-agents to register this clone and write the job.",
  );
  console.log(
    "The repository must have .config/jig.yaml committed on its default branch first.",
  );
  console.log(`  ${command}`);
}

function installHarness(
  installed: string,
  runner: Runner,
  context: {
    readonly layout: HubInstallLayout;
    readonly paths: HubInstallPaths;
    readonly agents: Accounts["agents"];
    readonly clone: string;
  },
  tool: Omit<WantedHarness["tool"], "pluginRoot">,
  programs: { readonly git: string; readonly gh: string; readonly bun: string },
  /** Whether an earlier run came to its end with these same files. */
  isPrepared: boolean,
): void {
  const { layout, paths, agents, clone } = context;
  const runtime = `/run/user/${agents.uid}`;
  const execution = {
    ...asAgent(layout, agents, { XDG_RUNTIME_DIR: runtime }),
    // Start beside the harness directory, in the agents' private state.
    cwd: paths.dispatcherDir,
    timeoutMs: 120_000,
  };
  const harness = join(installed, "harness");
  const program = join(harness, buildName());
  const pluginRoot = join(installed, "plugin-package/plugin");
  const matching = isPrepared
    ? matchingHarness(
        runner,
        readAgentFile(runner, paths.harnessInstallation, execution),
        {
          program,
          release: harness,
          tool: { ...tool, pluginRoot },
          git: programs.git,
          gh: programs.gh,
          bun: programs.bun,
        },
        execution,
      )
    : undefined;
  if (matching !== undefined) {
    for (const failure of matching.failures) console.error(`jig: ${failure}`);
    console.log(
      `  ok  the agents' harness is unchanged, so it was not installed again. Allowed dependency directories: ${matching.allowed.join(", ") || "none"}`,
    );
    return;
  }
  const command = [
    program,
    "install",
    "--release",
    harness,
    "--trust-key",
    join(harness, "release.pub"),
    "--git",
    programs.git,
    "--gh",
    programs.gh,
    "--bun",
    programs.bun,
    "--tool",
    `${tool.id}=${pluginRoot},${tool.program}`,
  ];
  const previous = previousDependencyDirs(
    runner,
    paths.harnessInstallation,
    execution,
  );
  const ran = mustRun(
    runner,
    command,
    "Installing the signed harness for the agents' account",
    execution,
  );
  if (previous.length > 0)
    console.log(
      `Removed allowed dependency directories: ${previous.join(", ")}.`,
    );

  const shell = `cd ${shellQuote(execution.cwd)} && HOME=${shellQuote(layout.agentsHome)} XDG_RUNTIME_DIR=${runtime} /usr/bin/env -u JIG_HOME`;
  const showCommand = (args: readonly string[]) =>
    `${shell} ${args.map(shellQuote).join(" ")}`;
  const gcPath = `PATH=${shellQuote(dirname(programs.git))}:"\${PATH:-/usr/bin:/bin}"`;
  const gcArgs = [program, "gc", "install", "--yes", "--repo", clone];
  const machineFile = join(layout.agentsHome, ".jig", USER_CONFIG_FILE);
  const registered = hasCollectionRegistration(
    readAgentFile(runner, machineFile, execution),
    clone,
  );
  reportHarnessJobs(
    ran,
    runtime,
    `${shell} ${gcPath} ${gcArgs.map(shellQuote).join(" ")}`,
    registered,
  );
  console.log(
    "If workspace setup creates dependency directories, the machine owner must name them before offering work. Each name applies to every repository using this machine's agents. A later run keeps that list, unless it has to install the harness again. Then it empties the list and says so.",
  );
  console.log(
    "To allow those directories again or for the first time, run this as jig-agents. Replace <name> with the folder name and repeat --dependencies=<name> for each additional name.",
  );
  console.log(`  ${showCommand([...command, "--dependencies=<name>"])}`);
}

function checkGhConfigPrivate(
  layout: HubInstallLayout,
  agents: Accounts["agents"],
): string {
  const dir = join(layout.agentsHome, ".config", "gh");
  ensureOwnedDirectory(join(layout.agentsHome, ".config"), agents, 0o700);
  ensureOwnedDirectory(dir, agents, 0o700);
  const hosts = join(dir, "hosts.yml");
  const stat = lstatSync(hosts, { throwIfNoEntry: false });
  if (stat !== undefined) {
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== agents.uid
    )
      throw new HubInstallError(
        "The gh sign-in is not a private file of the agents' account",
      );
    if ((stat.mode & 0o777) !== 0o600) chmodSync(hosts, 0o600);
  }
  return hosts;
}

function signInGh(
  layout: HubInstallLayout,
  agents: Accounts["agents"],
  runner: Runner,
  gh: string,
  token: string,
): void {
  const configDir = join(layout.agentsHome, ".config");
  const ghDir = join(configDir, "gh");
  ensureOwnedDirectory(configDir, agents, 0o700);
  ensureOwnedDirectory(ghDir, agents, 0o700);
  const hosts = join(ghDir, "hosts.yml");
  const before = lstatSync(hosts, { throwIfNoEntry: false });
  if (
    before !== undefined &&
    (!before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.uid !== agents.uid)
  )
    throw new HubInstallError(
      "The existing gh sign-in belongs to another account",
    );
  mustRun(
    runner,
    [gh, "auth", "login", "--hostname", "github.com", "--with-token"],
    "Signing gh in for the agents' account",
    {
      ...asAgent(layout, agents),
      input: `${token}\n`,
      timeoutMs: 60_000,
    },
  );
  mustRun(
    runner,
    [gh, "auth", "setup-git", "--hostname", "github.com"],
    "Configuring git to use the gh sign-in",
    { ...asAgent(layout, agents), timeoutMs: 60_000 },
  );
  checkGhConfigPrivate(layout, agents);
}

function cloneUrl(repository: AgentsJob["repository"]): string {
  return `https://github.com/${repository.owner}/${repository.name}.git`;
}

function removeOwnedTempClone(entry: string, ownerUid: number): void {
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isSymbolicLink() || stat.uid !== ownerUid)
    throw new HubInstallError(
      `${entry} is not a temporary clone directory of the agents' account`,
    );
  if (stat.isDirectory()) {
    rmSync(entry, { recursive: true, force: true });
    return;
  }
  if (stat.isFile()) {
    rmSync(entry, { force: true });
    return;
  }
  throw new HubInstallError(
    `${entry} is not a temporary clone directory of the agents' account`,
  );
}

function removeStagedCloneDirs(dir: string, ownerUid: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (
      name.startsWith(STAGING_PREFIX) &&
      /^[a-f0-9]{12}$/.test(name.slice(STAGING_PREFIX.length))
    )
      removeOwnedTempClone(join(dir, name), ownerUid);
  }
}

function ensureClone(
  job: AgentsJob,
  paths: HubInstallPaths,
  layout: HubInstallLayout,
  agents: Accounts["agents"],
  runner: Runner,
  git: string,
): string {
  const clone = clonePathOf(layout, job.repository);
  const existing = lstatSync(clone, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isDirectory() ||
      existing.isSymbolicLink() ||
      existing.uid !== agents.uid
    )
      throw new HubInstallError(
        `${clone} is not the agents' private clone of ${job.repository.owner}/${job.repository.name}`,
      );
    const origin = mustRun(
      runner,
      [git, "-C", clone, "remote", "get-url", "origin"],
      `Reading the origin of ${clone}`,
      { ...asAgent(layout, agents), timeoutMs: 30_000 },
    )
      .stdout.trim()
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "");
    if (
      origin.toLowerCase() !==
      `https://github.com/${job.repository.owner}/${job.repository.name}`.toLowerCase()
    )
      throw new HubInstallError(
        `${clone} has another origin than ${job.repository.owner}/${job.repository.name}`,
      );
    return clone;
  }
  ensureOwnedDirectory(paths.clonesDir, agents, 0o700);
  removeStagedCloneDirs(paths.clonesDir, agents.uid);
  const temp = join(
    paths.clonesDir,
    `${STAGING_PREFIX}${randomBytes(6).toString("hex")}`,
  );
  const ran = runner(
    [git, "clone", "--quiet", "--", cloneUrl(job.repository), temp],
    { ...asAgent(layout, agents), timeoutMs: 300_000 },
  );
  if (ran.exitCode !== 0) {
    removeOwnedTempClone(temp, agents.uid);
    throw new HubInstallError(
      `Cloning ${job.repository.owner}/${job.repository.name} failed${
        ran.stderr.trim() ? `: ${ran.stderr.trim()}` : ""
      }`,
    );
  }
  chownSync(temp, agents.uid, agents.gid);
  chmodSync(temp, 0o700);
  if (lstatSync(clone, { throwIfNoEntry: false }) !== undefined) {
    removeOwnedTempClone(temp, agents.uid);
    throw new HubInstallError(`${clone} appeared while cloning`);
  }
  renameSync(temp, clone);
  return clone;
}

function codexLoginStatusOk(
  runner: Runner,
  codexProgram: string,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  agents: Accounts["agents"],
): boolean {
  const ran = runner([codexProgram, "login", "status"], {
    ...asAgent(layout, agents, { CODEX_HOME: paths.codexHome }),
    timeoutMs: 30_000,
  });
  return ran.exitCode === 0;
}

function runCodexDeviceLogin(
  options: AgentsSetupOptions,
  command: readonly string[],
  runOptions: RunOptions,
  agents: Accounts["agents"],
): void {
  const execute = options.interactive ?? options.runner;
  if (execute !== undefined) {
    const ran = execute(command, runOptions);
    if (ran.exitCode !== 0)
      throw new HubInstallError(
        `The Codex device login did not complete${ran.exitCode === null ? "" : ` (exit ${ran.exitCode})`}`,
      );
    return;
  }
  const child = Bun.spawnSync([...command], {
    ...(runOptions.cwd === undefined ? {} : { cwd: runOptions.cwd }),
    ...(runOptions.env === undefined ? {} : { env: runOptions.env }),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    ...(runOptions.timeoutMs === undefined
      ? {}
      : { timeout: runOptions.timeoutMs }),
    uid: agents.uid,
    gid: agents.gid,
  });
  if (child.exitCode !== 0)
    throw new HubInstallError("The Codex device login did not complete");
}

function ensureCodexLogin(
  options: AgentsSetupOptions,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  agents: Accounts["agents"],
  runner: Runner,
  codexProgram: string,
): void {
  ensureOwnedDirectory(paths.codexHome, agents, 0o700);
  const auth = join(paths.codexHome, "auth.json");
  if (
    hasPrivateCodexAuth(auth, agents) &&
    hasUsableCodexAuth(auth) &&
    codexLoginStatusOk(runner, codexProgram, layout, paths, agents)
  )
    return;
  const runOptions: RunOptions = {
    ...asAgent(layout, agents, { CODEX_HOME: paths.codexHome }),
    timeoutMs: 600_000,
  };
  runCodexDeviceLogin(
    options,
    [codexProgram, "login", "--device-auth"],
    runOptions,
    agents,
  );
  const signedIn = lstatSync(auth, { throwIfNoEntry: false });
  if (
    signedIn === undefined ||
    !signedIn.isFile() ||
    signedIn.isSymbolicLink() ||
    signedIn.nlink !== 1 ||
    signedIn.uid !== agents.uid
  )
    throw new HubInstallError(
      "The Codex device login did not save its sign-in",
    );
  chmodSync(auth, 0o600);
  if (
    !hasUsableCodexAuth(auth) ||
    !codexLoginStatusOk(runner, codexProgram, layout, paths, agents)
  )
    throw new HubInstallError(
      "The Codex device login did not save a usable sign-in",
    );
}

const PRIVATE = { mode: 0o600 } as const;

function installPrivateSecrets(
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  accounts: Accounts,
  { tokens, changed, newSignIn }: Awaited<ReturnType<typeof settleSecrets>>,
): void {
  const { hub, agents } = accounts;
  ensureOwnedDirectory(layout.hubHome, hub, 0o700);
  ensureOwnedDirectory(layout.agentsHome, agents, 0o700);
  ensureOwnedDirectory(paths.harnessHome, agents, 0o700);
  ensureOwnedDirectory(paths.dispatcherDir, agents, 0o700);
  ensureOwnedDirectory(paths.clonesDir, agents, 0o700);
  // A run that was killed while it wrote a secret left it beside its file.
  removeStagingFilesIn([layout.hubHome, paths.dispatcherDir]);
  for (const role of changed)
    writeWhole(tokenPathOf(paths, role), `${tokens[role]}\n`, {
      ...PRIVATE,
      ...ownerOf(tokenOwnerOf(accounts, role)),
    });
  if (newSignIn !== undefined)
    writeWhole(paths.agentEnv, agentEnvDocument(newSignIn), {
      ...PRIVATE,
      ...ownerOf(agents),
    });
}

const ownerOf = ({ uid, gid }: Accounts["hub"]) => ({ uid, gid });

function jsonMatches(existing: string, expected: Record<string, unknown>) {
  try {
    return isDeepStrictEqual(JSON.parse(existing), expected);
  } catch (error) {
    swallow(error, "an existing JSON config file that is not valid JSON");
    return false;
  }
}

interface AgentConfigFile {
  readonly path: string;
  readonly what: string;
  readonly document: Record<string, unknown>;
}

/** The two files that a run writes last. */
function agentConfigFiles(
  job: AgentsJob,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  tools: { readonly git: string; readonly gh: string; readonly agent: string },
): readonly AgentConfigFile[] {
  return [
    {
      path: paths.publisherConfig,
      what: "publisher.json",
      document: publisherConfigDocument(job.repository, paths.publishToken),
    },
    {
      path: paths.hostConfig,
      what: "host.json",
      document: hostConfigDocument({
        installed: job.installed,
        layout,
        paths,
        repository: job.repository,
        clone: clonePathOf(layout, job.repository),
        agent: job.agent,
        git: tools.git,
        gh: tools.gh,
        agentProgram: tools.agent,
      }),
    },
  ];
}

/** Whether an earlier run came to its end: the clone and both files stand. */
function isPrepared(
  files: readonly AgentConfigFile[],
  clone: string,
  agents: Accounts["agents"],
): boolean {
  return (
    lstatSync(clone, { throwIfNoEntry: false })?.isDirectory() === true &&
    files.every(({ path, what, document }) => {
      const text = readPrivate(path, agents, what);
      return text !== undefined && jsonMatches(text, document);
    })
  );
}

export async function setupAgents(
  options: AgentsSetupOptions,
): Promise<AgentsSetupResult> {
  const job = resolveSetupJob(options);
  const layout = layoutWith(options.layout);
  const paths = pathsOf(layout);
  const runner = options.runner ?? runCommand;
  const accounts = options.accounts ?? ensureAccounts(runner, layout);
  const { hub, agents } = accounts;
  if (!COMMIT.test(basename(job.installed)))
    throw new HubInstallError("Expected an installed copy named by its commit");
  const secrets = await settleSecrets(
    job,
    paths,
    accounts,
    options.fetch === undefined ? {} : { fetch: options.fetch },
  );
  installPrivateSecrets(layout, paths, accounts, secrets);

  const choices = agentChoices();
  const harness = choices.find((entry) => entry.name === job.agent);
  if (harness === undefined)
    throw new HubInstallError(`The agent ${job.agent} is not supported`);
  const agentProgram = resolveProgram(
    harness.program,
    options.agentProgram ?? options.agentPrograms?.[job.agent],
  );
  const git = resolveProgram("git", options.gitPath);
  const gh = resolveProgram("gh", options.ghPath);
  const bun = options.bun ?? process.execPath;

  if (job.agent === choices[1].name)
    ensureCodexLogin(options, layout, paths, agents, runner, agentProgram);

  const source = await configureHubSource(
    {
      installed: job.installed,
      bun,
      layout,
      paths,
      hub,
      runner,
    } satisfies HubSourceRunner,
    job.repository,
    "hub",
    options.waitMs,
  );

  const files = agentConfigFiles(job, layout, paths, {
    git,
    gh,
    agent: agentProgram,
  });
  const clonePath = clonePathOf(layout, job.repository);
  installHarness(
    job.installed,
    runner,
    { layout, paths, agents, clone: clonePath },
    { id: harness.runtime, program: agentProgram },
    { git, gh, bun },
    isPrepared(files, clonePath, agents),
  );
  signInGh(layout, agents, runner, gh, secrets.tokens.dispatcherRead);
  const clone = ensureClone(job, paths, layout, agents, runner, git);
  for (const { path, what, document } of files)
    ensureWholeText(
      path,
      `${JSON.stringify(document, null, 2)}\n`,
      agents,
      what,
      0o600,
      (existing) => jsonMatches(existing, document),
    );
  return {
    installed: job.installed,
    repository: `${job.repository.owner}/${job.repository.name}`,
    repositoryId: job.repository.repositoryId,
    clone,
    agent: job.agent,
    sourceChanged: source.changed,
    sourceBound: source.bound,
  };
}

export const prepareAgents = setupAgents;
export const setupSourceAndAgents = setupAgents;
export const writeAgentEnv = agentEnvDocument;
export const agentEnvironmentText = agentEnvDocument;
export const hostConfig = hostConfigDocument;
export const publisherConfig = publisherConfigDocument;
