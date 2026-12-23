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
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  defaultHarness,
  harnessNamed,
} from "../../plugin/shared/agent-harness/index.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import { digestOf } from "../../packages/harness/src/digest.ts";
import { type Accounts, ensureAccounts } from "./accounts.ts";
import {
  mustRun,
  removeStagingFiles,
  type Ran,
  type RunOptions,
  type Runner,
  runCommand,
  writeWhole,
} from "./commands.ts";
import {
  type AgentsJob,
  checkGithubToken,
  defaultStageDirectory,
  distinctGithubTokens,
  ensureStageDirectory,
  readGithubTokenFile,
  type SecretSource,
  writeStageFile,
} from "./credentials.ts";
import {
  type HubInstallLayout,
  type HubInstallPaths,
  clonePathOf,
  layoutWith,
  pathsOf,
  STAGING_PREFIX,
} from "./layout.ts";
import { configureHubSource, type HubSourceRunner } from "./source.ts";
import { HubInstallError } from "./staging.ts";
import { buildName } from "../packages/harness/release.ts";

const JOB_KEYS = [
  "schema",
  "installed",
  "repository",
  "tokens",
  "agent",
  "agentSignIn",
  "stageDir",
  "installerUid",
  "installerGid",
] as const;
const REPOSITORY_KEYS = ["owner", "ownerId", "name", "repositoryId"] as const;
const SECRET_KEYS = ["path", "staged"] as const;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const COMMIT = /^[0-9a-f]{40}$/;

export interface AgentsSetupOptions {
  readonly jobPath?: string;
  readonly job?: AgentsJob;
  readonly installed?: string;
  readonly repository?:
    | string
    | {
        readonly owner: string;
        readonly ownerId: string;
        readonly name: string;
        readonly repositoryId: string;
      };
  readonly tokens?: {
    readonly hubRead?: SecretSource | string;
    readonly dispatcherRead?: SecretSource | string;
    readonly publish?: SecretSource | string;
  };
  readonly agent?: string;
  readonly agentSignIn?: SecretSource | string;
  readonly stageDir?: string;
  readonly installerUid?: number;
  readonly installerGid?: number;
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

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  what: string,
): void {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined)
    throw new HubInstallError(`${what} has an unknown field, ${unknown}`);
}

function textField(value: unknown, what: string, form: RegExp): string {
  if (typeof value !== "string" || !form.test(value))
    throw new HubInstallError(`${what} is not valid`);
  return value;
}

function sourceField(value: unknown, what: string): SecretSource {
  if (!isRecord(value))
    throw new HubInstallError(`${what} is not a secret source`);
  exactKeys(value, SECRET_KEYS, what);
  if (typeof value.path !== "string" || !isAbsolute(value.path))
    throw new HubInstallError(`${what} needs an absolute path`);
  if (typeof value.staged !== "boolean")
    throw new HubInstallError(`${what} says not whether it is staged`);
  return { path: value.path, staged: value.staged };
}

function privateSourceProblem(
  source: SecretSource,
  job: AgentsJob,
  what: string,
): string | undefined {
  if (!source.staged) return undefined;
  const secretsDir = join(job.stageDir, "secrets");
  if (dirname(source.path) !== secretsDir)
    return `${what} is not a staged secret of this install`;
  const stat = lstatSync(source.path, { throwIfNoEntry: false });
  if (stat === undefined) return `${what} is missing`;
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.uid !== job.installerUid ||
    (stat.mode & 0o777) !== 0o600
  )
    return `${what} is not a private staged file of the installing person`;
  return undefined;
}

function parseJob(value: unknown): AgentsJob {
  if (!isRecord(value))
    throw new HubInstallError("The agents' setup job is not an object");
  exactKeys(value, JOB_KEYS, "The agents' setup job");
  if (value.schema !== "jig-hub-install-agents/v1")
    throw new HubInstallError("The agents' setup job has another schema");
  const installed = textField(value.installed, "The installed copy", /^\//);
  if (!isRecord(value.repository))
    throw new HubInstallError("The agents' setup job has no repository");
  exactKeys(value.repository, REPOSITORY_KEYS, "The repository");
  const repository = value.repository;
  const owner = textField(repository.owner, "The repository owner", OWNER);
  const ownerId = textField(repository.ownerId, "The owner ID", ID);
  const name = textField(repository.name, "The repository name", NAME);
  const repositoryId = textField(
    repository.repositoryId,
    "The repository ID",
    ID,
  );
  if (!isRecord(value.tokens))
    throw new HubInstallError("The agents' setup job has no tokens");
  exactKeys(
    value.tokens,
    ["hubRead", "dispatcherRead", "publish"],
    "The tokens",
  );
  const tokens = {
    hubRead: sourceField(value.tokens.hubRead, "The hub read token"),
    dispatcherRead: sourceField(
      value.tokens.dispatcherRead,
      "The dispatcher read token",
    ),
    publish: sourceField(value.tokens.publish, "The publishing token"),
  };
  const allowed = [defaultHarness().name, CODEX_NAME];
  const agent = textField(value.agent, "The agent", /^[A-Za-z0-9._-]{1,100}$/);
  if (!allowed.includes(agent))
    throw new HubInstallError(`The agent ${agent} is not supported`);
  const agentSignIn =
    value.agentSignIn === undefined
      ? undefined
      : sourceField(value.agentSignIn, "The agent sign-in");
  if (agent === defaultHarness().name && agentSignIn === undefined)
    throw new HubInstallError("The agent sign-in is missing from the job");
  if (agent !== defaultHarness().name && agentSignIn !== undefined)
    throw new HubInstallError("Only the default agent uses a sign-in file");
  const stageDir = textField(value.stageDir, "The staging directory", /^\//);
  const installerUid = value.installerUid;
  const installerGid = value.installerGid;
  if (
    typeof installerUid !== "number" ||
    !Number.isSafeInteger(installerUid) ||
    installerUid < 0 ||
    typeof installerGid !== "number" ||
    !Number.isSafeInteger(installerGid) ||
    installerGid < 0
  )
    throw new HubInstallError("The agents' setup job has no installing user");
  const job: AgentsJob = {
    schema: "jig-hub-install-agents/v1",
    installed,
    repository: { owner, ownerId, name, repositoryId },
    tokens,
    agent,
    ...(agentSignIn === undefined ? {} : { agentSignIn }),
    stageDir,
    installerUid,
    installerGid,
  };
  for (const [what, source] of [
    ["The hub read token", job.tokens.hubRead],
    ["The dispatcher read token", job.tokens.dispatcherRead],
    ["The publishing token", job.tokens.publish],
    ...(job.agentSignIn === undefined
      ? []
      : ([["The agent sign-in", job.agentSignIn]] as const)),
  ] as const) {
    const problem = privateSourceProblem(source, job, what);
    if (problem !== undefined) throw new HubInstallError(problem);
  }
  return job;
}

function readAgentsJob(jobPath: string): AgentsJob {
  if (!isAbsolute(jobPath))
    throw new HubInstallError("The agents' setup job path must be absolute");
  const stat = lstatSync(jobPath, { throwIfNoEntry: false });
  if (stat === undefined)
    throw new HubInstallError(`The agents' setup job is missing: ${jobPath}`);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o777) !== 0o600
  )
    throw new HubInstallError(
      `${jobPath} must be the installing person's private job file (mode 0600)`,
    );
  if (stat.size > 65_536)
    throw new HubInstallError("The agents' setup job is too large");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(jobPath, "utf8"));
  } catch {
    throw new HubInstallError("The agents' setup job is not valid JSON");
  }
  const job = parseJob(value);
  if (stat.uid !== job.installerUid)
    throw new HubInstallError(
      "The agents' setup job is not owned by the installing person",
    );
  const anyStaged = [
    job.tokens.hubRead,
    job.tokens.dispatcherRead,
    job.tokens.publish,
    ...(job.agentSignIn === undefined ? [] : [job.agentSignIn]),
  ].some((source) => source.staged);
  if (anyStaged) {
    const stageStat = lstatSync(job.stageDir, { throwIfNoEntry: false });
    if (
      stageStat === undefined ||
      !stageStat.isDirectory() ||
      stageStat.isSymbolicLink() ||
      stageStat.uid !== job.installerUid ||
      (stageStat.mode & 0o777) !== 0o700
    )
      throw new HubInstallError(
        "The staging directory is not private to the installing person",
      );
  }
  return job;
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

function ensureSecret(
  path: string,
  expected: string,
  token: string,
  owner: Accounts["hub"] | Accounts["agents"],
  what: string,
): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isFile() ||
      existing.isSymbolicLink() ||
      existing.nlink !== 1 ||
      existing.uid !== owner.uid ||
      (existing.mode & 0o777) !== 0o600
    )
      throw new HubInstallError(
        `The existing ${what} must be a private file of ${owner.name} (mode 0600)`,
      );
    if (readGithubTokenFile(path, `The existing ${what}`) !== token)
      throw new HubInstallError(
        `The existing ${what} differs from the supplied credential; refusing to replace it`,
      );
    return;
  }
  writeWhole(path, expected, {
    mode: 0o600,
    uid: owner.uid,
    gid: owner.gid,
  });
}

function ensureWholeText(
  path: string,
  text: string,
  owner: Accounts["agents"],
  what: string,
  mode = 0o600,
  compare: (existing: string) => boolean = (existing) => existing === text,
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
      throw new HubInstallError(
        `The existing ${what} differs from this installation; refusing to replace it`,
      );
    return;
  }
  writeWhole(path, text, { mode, uid: owner.uid, gid: owner.gid });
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
  removeStagingFiles(paths.clonesDir);
  const temp = join(
    paths.clonesDir,
    `${STAGING_PREFIX}${randomBytes(6).toString("hex")}`,
  );
  const ran = runner(
    [git, "clone", "--quiet", "--", cloneUrl(job.repository), temp],
    { ...asAgent(layout, agents), timeoutMs: 300_000 },
  );
  if (ran.exitCode !== 0) {
    rmSync(temp, { recursive: true, force: true });
    throw new HubInstallError(
      `Cloning ${job.repository.owner}/${job.repository.name} failed${
        ran.stderr.trim() ? `: ${ran.stderr.trim()}` : ""
      }`,
    );
  }
  chownSync(temp, agents.uid, agents.gid);
  chmodSync(temp, 0o700);
  if (lstatSync(clone, { throwIfNoEntry: false }) !== undefined) {
    rmSync(temp, { recursive: true, force: true });
    throw new HubInstallError(`${clone} appeared while cloning`);
  }
  renameSync(temp, clone);
  return clone;
}

function ensureCodexLogin(
  options: AgentsSetupOptions,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  agents: Accounts["agents"],
  codexProgram: string,
): void {
  ensureOwnedDirectory(paths.codexHome, agents, 0o700);
  const auth = join(paths.codexHome, "auth.json");
  const existing = lstatSync(auth, { throwIfNoEntry: false });
  if (existing !== undefined) {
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
    return;
  }
  const command = [codexProgram, "login", "--device-auth"];
  const runOptions: RunOptions = {
    ...asAgent(layout, agents, { CODEX_HOME: paths.codexHome }),
    timeoutMs: 600_000,
  };
  if (options.interactive !== undefined) {
    const ran = options.interactive(command, runOptions);
    if (ran.exitCode !== 0)
      throw new HubInstallError(
        `The Codex device login did not complete${ran.exitCode === null ? "" : ` (exit ${ran.exitCode})`}`,
      );
  } else if (options.runner !== undefined) {
    const ran = options.runner(command, runOptions);
    if (ran.exitCode !== 0)
      throw new HubInstallError(
        `The Codex device login did not complete${ran.exitCode === null ? "" : ` (exit ${ran.exitCode})`}`,
      );
  } else {
    const child = Bun.spawnSync(command, {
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
  const signedIn = lstatSync(auth, { throwIfNoEntry: false });
  if (
    signedIn === undefined ||
    !signedIn.isFile() ||
    signedIn.isSymbolicLink() ||
    signedIn.uid !== agents.uid
  )
    throw new HubInstallError(
      "The Codex device login did not save its sign-in",
    );
  chmodSync(auth, 0o600);
}

function directSecret(
  value: SecretSource | string | undefined,
  stageDir: string,
  what: string,
): SecretSource | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return value;
  if (isAbsolute(value)) {
    const stat = lstatSync(value, { throwIfNoEntry: false });
    if (stat?.isFile() === true) return { path: value, staged: false };
  }
  ensureStageDirectory(stageDir);
  const secrets = join(stageDir, "secrets");
  const existing = lstatSync(secrets, { throwIfNoEntry: false });
  if (existing === undefined) mkdirSync(secrets, { mode: 0o700 });
  const path = writeStageFile(secrets, `${checkGithubToken(value, what)}\n`, {
    mode: 0o600,
  });
  return { path, staged: true };
}

function directJob(options: AgentsSetupOptions): AgentsJob | undefined {
  if (
    options.installed === undefined ||
    options.repository === undefined ||
    options.tokens === undefined
  )
    return undefined;
  if (typeof options.repository === "string")
    throw new HubInstallError(
      "The repository's stable IDs are needed; pass the validated repository",
    );
  const stageDir = options.stageDir ?? defaultStageDirectory();
  const hubRead = directSecret(
    options.tokens.hubRead,
    stageDir,
    "The hub read token",
  );
  const dispatcherRead = directSecret(
    options.tokens.dispatcherRead,
    stageDir,
    "The dispatcher read token",
  );
  const publish = directSecret(
    options.tokens.publish,
    stageDir,
    "The publishing token",
  );
  if (
    hubRead === undefined ||
    dispatcherRead === undefined ||
    publish === undefined
  )
    throw new HubInstallError("The three GitHub tokens are needed");
  const agent = options.agent ?? defaultHarness().name;
  const agentSignIn =
    agent === defaultHarness().name
      ? directSecret(options.agentSignIn, stageDir, "The agent sign-in")
      : undefined;
  return {
    schema: "jig-hub-install-agents/v1",
    installed: options.installed,
    repository: options.repository,
    tokens: { hubRead, dispatcherRead, publish },
    agent,
    ...(agentSignIn === undefined ? {} : { agentSignIn }),
    stageDir,
    installerUid: options.installerUid ?? process.getuid?.() ?? 0,
    installerGid: options.installerGid ?? process.getgid?.() ?? 0,
  };
}

export async function setupAgents(
  options: AgentsSetupOptions,
): Promise<AgentsSetupResult> {
  const built = directJob(options);
  const job =
    options.jobPath !== undefined
      ? readAgentsJob(options.jobPath)
      : parseJob(options.job ?? built);
  const layout = layoutWith(options.layout);
  const paths = pathsOf(layout);
  const runner = options.runner ?? runCommand;
  const accounts = options.accounts ?? ensureAccounts(runner, layout);
  const hub = accounts.hub;
  const agents = accounts.agents;
  if (!COMMIT.test(basename(job.installed)))
    throw new HubInstallError("Expected an installed copy named by its commit");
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
  distinctGithubTokens({
    hubRead,
    dispatcherRead,
    publish,
  });
  const agentSignIn =
    job.agentSignIn === undefined
      ? undefined
      : (() => {
          const token = checkGithubToken(
            readGithubTokenFile(job.agentSignIn.path, "The agent sign-in"),
            "The agent sign-in",
          );
          return token;
        })();

  ensureOwnedDirectory(layout.hubHome, hub, 0o700);
  ensureOwnedDirectory(layout.agentsHome, agents, 0o700);
  ensureOwnedDirectory(paths.harnessHome, agents, 0o700);
  ensureOwnedDirectory(paths.dispatcherDir, agents, 0o700);
  ensureOwnedDirectory(paths.clonesDir, agents, 0o700);
  ensureSecret(
    paths.hubReadToken,
    `${hubRead}\n`,
    hubRead,
    hub,
    "hub read token",
  );
  ensureSecret(
    paths.dispatcherReadToken,
    `${dispatcherRead}\n`,
    dispatcherRead,
    agents,
    "dispatcher read token",
  );
  ensureSecret(
    paths.publishToken,
    `${publish}\n`,
    publish,
    agents,
    "publishing token",
  );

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

  if (job.agentSignIn !== undefined && agentSignIn !== undefined) {
    ensureWholeText(
      paths.agentEnv,
      agentEnvDocument(agentSignIn),
      agents,
      "agent.env",
      0o600,
      (existing) => existing.trim() === agentEnvDocument(agentSignIn).trim(),
    );
  }
  if (job.agent === choices[1].name)
    ensureCodexLogin(options, layout, paths, agents, agentProgram);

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
  signInGh(layout, agents, runner, gh, dispatcherRead);
  const clone = ensureClone(job, paths, layout, agents, runner, git);
  const publisher = publisherConfigDocument(job.repository, paths.publishToken);
  ensureWholeText(
    paths.publisherConfig,
    `${JSON.stringify(publisher, null, 2)}\n`,
    agents,
    "publisher.json",
    0o600,
    (existing) => {
      try {
        return isDeepStrictEqual(JSON.parse(existing), publisher);
      } catch (error) {
        swallow(error, "an existing publisher.json that is not JSON");
        return false;
      }
    },
  );
  const host = hostConfigDocument({
    installed: job.installed,
    layout,
    paths,
    repository: job.repository,
    clone,
    agent: job.agent,
    git,
    gh,
    agentProgram,
  });
  ensureWholeText(
    paths.hostConfig,
    `${JSON.stringify(host, null, 2)}\n`,
    agents,
    "host.json",
    0o600,
    (existing) => {
      try {
        return isDeepStrictEqual(JSON.parse(existing), host);
      } catch (error) {
        swallow(error, "an existing host.json that is not JSON");
        return false;
      }
    },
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
