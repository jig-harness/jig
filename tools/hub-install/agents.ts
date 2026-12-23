// Scope: the privileged agents' setup during a new hub's wait. It installs
// the three credentials in their private destinations, adds the source to
// hub.json and binds it, installs the signed harness for jig-agents, signs
// in gh, clones the repository, and writes the host's files whole.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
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
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import {
  defaultHarness,
  harnessNamed,
} from "../../plugin/shared/agent-harness/index.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { buildName } from "../packages/harness/release.ts";
import { type Accounts, ensureAccounts } from "./accounts.ts";
import { type DirectJobInput, resolveSetupJob } from "./agents-job.ts";
import {
  mustRun,
  type Ran,
  type RunOptions,
  type Runner,
  runCommand,
  writeWhole,
} from "./commands.ts";
import {
  type AgentsJob,
  checkGithubToken,
  distinctGithubTokens,
  readGithubTokenFile,
} from "./credentials.ts";
import {
  clonePathOf,
  type HubInstallLayout,
  type HubInstallPaths,
  layoutWith,
  pathsOf,
  STAGING_PREFIX,
} from "./layout.ts";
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

function ensureSecret(
  path: string,
  expected: string,
  token: string,
  owner: Accounts["hub"] | Accounts["agents"],
  what: string,
): void {
  ensureWholeText(
    path,
    expected,
    owner,
    what,
    0o600,
    () => readGithubTokenFile(path, `The existing ${what}`) === token,
    `The existing ${what} differs from the supplied credential; refusing to replace it`,
  );
}

export function agentEnvDocument(token: string): string {
  return `CLAUDE_CODE_OAUTH_TOKEN=${token}\n`;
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

function installHarness(
  options: AgentsSetupOptions,
  job: AgentsJob,
  layout: HubInstallLayout,
  agents: Accounts["agents"],
  runner: Runner,
  agentProgram: string,
  git: string,
  gh: string,
): void {
  const harness = join(job.installed, "harness");
  const program = join(harness, buildName());
  const command = [
    program,
    "install",
    "--release",
    harness,
    "--trust-key",
    join(harness, "release.pub"),
    "--git",
    git,
    "--gh",
    gh,
    "--bun",
    options.bun ?? process.execPath,
    "--tool",
    `${job.agent}=${join(job.installed, "plugin-package/plugin")},${agentProgram}`,
  ];
  mustRun(
    runner,
    command,
    "Installing the signed harness for the agents' account",
    { ...asAgent(layout, agents), timeoutMs: 120_000 },
  );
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

function checkPrivateCodexAuth(
  authPath: string,
  agents: Accounts["agents"],
): "missing" | "private" {
  const existing = lstatSync(authPath, { throwIfNoEntry: false });
  if (existing === undefined) return "missing";
  if (
    !existing.isFile() ||
    existing.isSymbolicLink() ||
    existing.nlink !== 1 ||
    existing.uid !== agents.uid ||
    (existing.mode & 0o777) !== 0o600
  )
    throw new HubInstallError(
      "The Codex sign-in is not a private file of the agents' account (mode 0600)",
    );
  return "private";
}

function hasUsableCodexAuth(authPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.tokens)) return false;
    const token = parsed.tokens.access_token;
    const account = parsed.tokens.account_id;
    if (
      typeof token !== "string" ||
      token === "" ||
      typeof account !== "string" ||
      account === ""
    )
      return false;
    const payload = token.split(".")[1] ?? "";
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    if (!isRecord(claims) || typeof claims.exp !== "number") return false;
    if (!Number.isFinite(claims.exp)) return false;
    return claims.exp * 1_000 > Temporal.Now.instant().epochMilliseconds;
  } catch (error) {
    swallow(error, "an incomplete or unreadable Codex auth.json");
    return false;
  }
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
    checkPrivateCodexAuth(auth, agents) === "private" &&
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

function readJobSecrets(job: AgentsJob) {
  const hubRead = readGithubTokenFile(
    job.tokens.hubRead.path,
    "The hub read token",
  );
  const dispatcherRead = readGithubTokenFile(
    job.tokens.dispatcherRead.path,
    "The dispatcher read token",
  );
  const publish = readGithubTokenFile(
    job.tokens.publish.path,
    "The publishing token",
  );
  distinctGithubTokens({ hubRead, dispatcherRead, publish });
  const agentSignIn =
    job.agentSignIn === undefined
      ? undefined
      : checkGithubToken(
          readGithubTokenFile(job.agentSignIn.path, "The agent sign-in"),
          "The agent sign-in",
        );
  return { hubRead, dispatcherRead, publish, agentSignIn };
}

function installPrivateSecrets(
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  hub: Accounts["hub"],
  agents: Accounts["agents"],
  secrets: ReturnType<typeof readJobSecrets>,
): void {
  ensureOwnedDirectory(layout.hubHome, hub, 0o700);
  ensureOwnedDirectory(layout.agentsHome, agents, 0o700);
  ensureOwnedDirectory(paths.harnessHome, agents, 0o700);
  ensureOwnedDirectory(paths.dispatcherDir, agents, 0o700);
  ensureOwnedDirectory(paths.clonesDir, agents, 0o700);
  ensureSecret(
    paths.hubReadToken,
    `${secrets.hubRead}\n`,
    secrets.hubRead,
    hub,
    "hub read token",
  );
  ensureSecret(
    paths.dispatcherReadToken,
    `${secrets.dispatcherRead}\n`,
    secrets.dispatcherRead,
    agents,
    "dispatcher read token",
  );
  ensureSecret(
    paths.publishToken,
    `${secrets.publish}\n`,
    secrets.publish,
    agents,
    "publishing token",
  );
}

function jsonMatches(existing: string, expected: Record<string, unknown>) {
  try {
    return isDeepStrictEqual(JSON.parse(existing), expected);
  } catch (error) {
    swallow(error, "an existing JSON config file that is not valid JSON");
    return false;
  }
}

function writeAgentConfigFiles(
  job: AgentsJob,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  agents: Accounts["agents"],
  clone: string,
  tools: { readonly git: string; readonly gh: string; readonly agent: string },
): void {
  const publisher = publisherConfigDocument(job.repository, paths.publishToken);
  ensureWholeText(
    paths.publisherConfig,
    `${JSON.stringify(publisher, null, 2)}\n`,
    agents,
    "publisher.json",
    0o600,
    (existing) => jsonMatches(existing, publisher),
  );
  const host = hostConfigDocument({
    installed: job.installed,
    layout,
    paths,
    repository: job.repository,
    clone,
    agent: job.agent,
    git: tools.git,
    gh: tools.gh,
    agentProgram: tools.agent,
  });
  ensureWholeText(
    paths.hostConfig,
    `${JSON.stringify(host, null, 2)}\n`,
    agents,
    "host.json",
    0o600,
    (existing) => jsonMatches(existing, host),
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
  const secrets = readJobSecrets(job);
  installPrivateSecrets(layout, paths, hub, agents, secrets);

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

  if (job.agentSignIn !== undefined && secrets.agentSignIn !== undefined) {
    const envText = agentEnvDocument(secrets.agentSignIn);
    ensureWholeText(
      paths.agentEnv,
      envText,
      agents,
      "agent.env",
      0o600,
      (existing) => existing.trim() === envText.trim(),
    );
  }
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

  installHarness(options, job, layout, agents, runner, agentProgram, git, gh);
  signInGh(layout, agents, runner, gh, secrets.dispatcherRead);
  const clone = ensureClone(job, paths, layout, agents, runner, git);
  writeAgentConfigFiles(job, layout, paths, agents, clone, {
    git,
    gh,
    agent: agentProgram,
  });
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
