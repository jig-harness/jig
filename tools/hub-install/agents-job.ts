// Scope: parsing and validating the agents' setup job file and direct options.
// Staged secret files must belong privately to the installing user inside the
// staging directory before the privileged step reads them.
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import { defaultHarness } from "../../plugin/shared/agent-harness/index.ts";
import { ownedRegularFile } from "./commands.ts";
import {
  type AgentsJob,
  checkGithubToken,
  defaultStageDirectory,
  ensureStageDirectory,
  type JobSecret,
  type SecretSource,
  writeStageFile,
} from "./credentials.ts";
import { HubInstallError } from "./staging.ts";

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
const TOKEN_KEYS = ["hubRead", "dispatcherRead", "publish"] as const;
const SECRET_KEYS = ["path", "staged"] as const;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

export interface DirectJobInput {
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

function sourceField(value: unknown, what: string): JobSecret {
  if (value === "saved") return value;
  if (!isRecord(value))
    throw new HubInstallError(`${what} is not a secret source`);
  exactKeys(value, SECRET_KEYS, what);
  if (typeof value.path !== "string" || !isAbsolute(value.path))
    throw new HubInstallError(`${what} needs an absolute path`);
  if (typeof value.staged !== "boolean")
    throw new HubInstallError(`${what} says not whether it is staged`);
  return { path: value.path, staged: value.staged };
}

function parseRepositoryField(value: unknown): AgentsJob["repository"] {
  if (!isRecord(value))
    throw new HubInstallError("The agents' setup job has no repository");
  exactKeys(value, REPOSITORY_KEYS, "The repository");
  return {
    owner: textField(value.owner, "The repository owner", OWNER),
    ownerId: textField(value.ownerId, "The owner ID", ID),
    name: textField(value.name, "The repository name", NAME),
    repositoryId: textField(value.repositoryId, "The repository ID", ID),
  };
}

function parseTokensField(value: unknown): AgentsJob["tokens"] {
  if (!isRecord(value))
    throw new HubInstallError("The agents' setup job has no tokens");
  exactKeys(value, TOKEN_KEYS, "The tokens");
  return {
    hubRead: sourceField(value.hubRead, "The hub read token"),
    dispatcherRead: sourceField(
      value.dispatcherRead,
      "The dispatcher read token",
    ),
    publish: sourceField(value.publish, "The publishing token"),
  };
}

function parseAgentFields(value: Record<string, unknown>): {
  readonly agent: string;
  readonly agentSignIn?: JobSecret;
} {
  const defaultAgent = defaultHarness().name;
  const agent = textField(value.agent, "The agent", /^[A-Za-z0-9._-]{1,100}$/);
  if (agent !== defaultAgent && agent !== CODEX_NAME)
    throw new HubInstallError(`The agent ${agent} is not supported`);
  const agentSignIn =
    value.agentSignIn === undefined
      ? undefined
      : sourceField(value.agentSignIn, "The agent sign-in");
  if (agent === defaultAgent && agentSignIn === undefined)
    throw new HubInstallError("The agent sign-in is missing from the job");
  if (agent !== defaultAgent && agentSignIn !== undefined)
    throw new HubInstallError("Only the default agent uses a sign-in file");
  return agentSignIn === undefined ? { agent } : { agent, agentSignIn };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function parseInstallerIds(value: Record<string, unknown>): {
  readonly installerUid: number;
  readonly installerGid: number;
} {
  const installerUid = nonNegativeInt(value.installerUid);
  const installerGid = nonNegativeInt(value.installerGid);
  if (installerUid === undefined || installerGid === undefined)
    throw new HubInstallError("The agents' setup job has no installing user");
  return { installerUid, installerGid };
}

function privateSourceProblem(
  source: JobSecret,
  job: AgentsJob,
  what: string,
): string | undefined {
  if (source === "saved" || !source.staged) return undefined;
  const secretsDir = join(job.stageDir, "secrets");
  if (dirname(source.path) !== secretsDir)
    return `${what} is not a staged secret of this install`;
  const stat = lstatSync(source.path, { throwIfNoEntry: false });
  if (stat === undefined) return `${what} is missing`;
  return ownedRegularFile(stat, job.installerUid, 0o600)
    ? undefined
    : `${what} is not a private staged file of the installing person`;
}

function verifyStagedSources(job: AgentsJob): void {
  const entries: readonly (readonly [string, JobSecret])[] = [
    ["The hub read token", job.tokens.hubRead],
    ["The dispatcher read token", job.tokens.dispatcherRead],
    ["The publishing token", job.tokens.publish],
    ...(job.agentSignIn === undefined
      ? []
      : ([["The agent sign-in", job.agentSignIn]] as const)),
  ];
  for (const [what, source] of entries) {
    const problem = privateSourceProblem(source, job, what);
    if (problem !== undefined) throw new HubInstallError(problem);
  }
}

export function parseJob(value: unknown): AgentsJob {
  if (!isRecord(value))
    throw new HubInstallError("The agents' setup job is not an object");
  exactKeys(value, JOB_KEYS, "The agents' setup job");
  if (value.schema !== "jig-hub-install-agents/v1")
    throw new HubInstallError("The agents' setup job has another schema");
  const installed = textField(value.installed, "The installed copy", /^\//);
  const repository = parseRepositoryField(value.repository);
  const tokens = parseTokensField(value.tokens);
  const { agent, agentSignIn } = parseAgentFields(value);
  const stageDir = textField(value.stageDir, "The staging directory", /^\//);
  const { installerUid, installerGid } = parseInstallerIds(value);
  const job: AgentsJob = {
    schema: "jig-hub-install-agents/v1",
    installed,
    repository,
    tokens,
    agent,
    ...(agentSignIn === undefined ? {} : { agentSignIn }),
    stageDir,
    installerUid,
    installerGid,
  };
  verifyStagedSources(job);
  return job;
}

function assertPrivateStageDir(stageDir: string, uid: number): void {
  const stageStat = lstatSync(stageDir, { throwIfNoEntry: false });
  if (
    stageStat === undefined ||
    !stageStat.isDirectory() ||
    stageStat.isSymbolicLink() ||
    stageStat.uid !== uid ||
    (stageStat.mode & 0o777) !== 0o700
  )
    throw new HubInstallError(
      "The staging directory is not private to the installing person",
    );
}

export function readAgentsJob(jobPath: string): AgentsJob {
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
  ].some((source) => source !== "saved" && source.staged);
  if (anyStaged) assertPrivateStageDir(job.stageDir, job.installerUid);
  return job;
}

function directSecret(
  value: SecretSource | string | undefined,
  stageDir: string,
  what: string,
): JobSecret | undefined {
  if (value === undefined || value === "saved") return value;
  if (typeof value !== "string") return value;
  if (isAbsolute(value)) {
    const stat = lstatSync(value, { throwIfNoEntry: false });
    if (stat?.isFile() === true) return { path: value, staged: false };
  }
  ensureStageDirectory(stageDir);
  const secrets = join(stageDir, "secrets");
  if (lstatSync(secrets, { throwIfNoEntry: false }) === undefined)
    mkdirSync(secrets, { mode: 0o700 });
  const path = writeStageFile(secrets, `${checkGithubToken(value, what)}\n`, {
    mode: 0o600,
  });
  return { path, staged: true };
}

function directJob(options: DirectJobInput): AgentsJob | undefined {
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
  if (!hubRead || !dispatcherRead || !publish)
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

export function resolveSetupJob(options: DirectJobInput): AgentsJob {
  if (options.jobPath !== undefined) return readAgentsJob(options.jobPath);
  return parseJob(options.job ?? directJob(options));
}
