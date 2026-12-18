/**
 * The machine file, `$JIG_HOME/dispatch.yaml` (default `~/.jig/dispatch.yaml`),
 * as the harness's kept code reads it: the accounts a host bills (subscription
 * accounts and provider accounts), the credential command that resolves a
 * provider account's reference, the worker roles, the people the host serves
 * and the per-repository entries local mode reads.
 *
 * The same file is read on hosts by a release that still writes and reads the
 * dispatcher's own keys (`hub`, `change_probe`, `local_loop`, `notify`,
 * `steward`, the tick's limits and the rest). This reader treats every key it
 * does not read as opaque and never refuses one: refusing an unknown key, so
 * that a misspelt dial never reads as its default, stays the dispatcher
 * reader's job while the dispatcher exists (`dispatch/lib/machine-config.ts`,
 * which builds on the parts exported here).
 *
 * Imports only kept code, so a skill, a tool or `jig budget` reads the file
 * without loading the dispatcher.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isMapping, jigHome } from "../config-layers.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import { isoFromMs, parseMs } from "../time.ts";
import { load } from "../yaml.ts";
import { machineAccounts } from "./accounts.ts";
import type { AccountReserve } from "./reserve.ts";
import type { StageCaps } from "./stage-caps.ts";
import {
  type MachineStage,
  machineStages,
  type ServedStage,
} from "./stages.ts";
import type { Tier } from "./tiers.ts";
import {
  type CredentialSettings,
  credentialSettings,
  type ProviderAccount,
} from "./provider-account.ts";
import {
  type ServedPerson,
  serveDefaults,
  servedPeople,
} from "./serve-config.ts";
import {
  type Checked,
  distinct,
  each,
  flag,
  invalid,
  isSearchPath,
  list,
  only,
  path,
} from "./values.ts";
import { type WorkersSettings, workersSettings } from "./workers-config.ts";

export type { MachineStage };

/** The accounts' default ceiling of sessions at once, when an account names none. */
const DEFAULT_MAX_PER_ACCOUNT = 2;

export interface MachineAccount {
  /** The account's name here, which launch records and walls are keyed by. */
  name: string;
  /**
   * The agent tool the account bills: it chooses the
   * agent every session on the account runs in. Any name is accepted; one
   * the drive documents no pass command for is reported and never admitted.
   * A provider account's is its harness's program
   * (`HARNESS_VENDOR`).
   */
  vendor: string;
  /** The account's Orca profile configuration directory (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`). */
  configDir: string;
  /** What the drive's identity resolver reads from that directory: an email address or an account id; a provider account's derived `provider:<provider>:<fingerprint>`. */
  identity: string;
  /** Sessions the dispatcher may hold on it at once. */
  maxPerAccount: number;
  /** Slots kept free for `jig worker` on the account (`accounts[].reserve_for_workers`): dispatch admits new launches only below `maxPerAccount - reserveForWorkers`. Absent when 0. */
  reserveForWorkers?: number;
  /** The local file that supplied the cap, when it overrode the base. */
  maxPerAccountSource?: string;
  /** The launching stages it serves (`account-stages.ts`); absent, every one. */
  stages?: ServedStage[];
  /** The most slots each capped launching stage may hold on it (`account-stage-caps.ts`); absent, none. */
  stageCaps?: StageCaps;
  /** The local file that supplied the stage caps, when it overrode the base. */
  stageCapsSource?: string;
  /** The pickup complexity tiers it serves (`account-tiers.ts`); absent, every one. */
  tiers?: Tier[];
  /** The pass deadline in seconds for this account's drive and follow-up passes (`accounts[].pass_timeout`); absent, the global pass deadline. */
  passTimeoutSec?: number;
  /** Whether it hands repair re-drives to an account that does not (`account-escalation.ts`); absent, true for a provider account and false for a subscription account. */
  escalateRepairs?: boolean;
  /** Outside consumers that share this account (`accounts[].outside_consumers`); absent when unshared. */
  outsideConsumers?: string[];
  /** Reserved free share (percent) per usage window (`accounts[].reserve`); absent when none. */
  reserve?: AccountReserve;
  /** A provider account's fields (`kind: provider`); absent for a subscription account, whose vendor is its provider. */
  provider?: ProviderAccount;
}

export interface MachineRepository {
  path: string;
  stages: MachineStage[];
  followupSince: string | null;
  /**
   * Whether this host owns the repository's board, notifications, history
   * rows and labels; `true` by default, so a single machine keeps them. A host
   * that does not own a repository another host also dispatches launches,
   * re-arms, re-drives and takes over through the shared records, and writes
   * none of those.
   */
  owner: boolean;
  /** The completed hub release chosen for local ownership on this host. */
  ownerReleaseProof?: string;
}

/**
 * What the process runtime's settings hold that kept code reads: the `PATH`
 * the wrapper runs under and the variables of the credential command. The
 * dispatcher's own reader keeps the rest of the section (`env_keep`, the
 * session limits).
 */
export interface MachineProcess {
  path?: string;
  /** The credential command's variables (`credential_env`), which only a provider account's wrapper gets, to resolve its credential with. */
  credentialEnv?: string[];
}

/** The machine file as kept code reads it. */
export interface MachineFile {
  path: string;
  /** Where sessions run: the file's `runtime`, else the platform's default. */
  runtime?: "orca" | "process";
  process?: MachineProcess;
  /** People authorized by this host, never by a repository overlay. */
  serve?: ServedPerson[];
  /**
   * The repository that starts the served items no repository label places,
   * by tracker namespace (lower case) to checkout path: one per namespace,
   * so two repositories sharing a tracker never both start such an item.
   */
  serveDefaults?: Record<string, string>;
  repositories: MachineRepository[];
  accounts: MachineAccount[];
  /** How a provider account's credential reference is resolved (`credential_command`, `credential_timeout`, `provider_hosts`); absent where a test builds a configuration by hand. */
  credentials?: CredentialSettings;
  /** Host worker pool defaults and role-to-account bindings (`workers`). */
  workers?: WorkersSettings;
}

/**
 * Why the machine file, or one of its values, is refused: `unreadable` for a
 * file that cannot be read or is not YAML, `invalid` for a value that does
 * not validate. The reason names the file and the setting.
 */
export type MachineFileCode = "unreadable" | "invalid";

export function machineFilePath(
  env: Record<string, string | undefined> = process.env,
): string {
  return join(jigHome(env), "dispatch.yaml");
}

const REPOSITORY_KEYS = [
  "path",
  "stages",
  "followup_since",
  "owner",
  "owner_release_proof",
];

function since(value: unknown, where: string): Checked<string | null> {
  if (value === undefined || value === null) return ok(null);
  const raw = value instanceof Date ? value.toISOString() : value;
  if (typeof raw !== "string" || !Number.isFinite(parseMs(raw)))
    return invalid(`${where} must be a date`);
  return ok(isoFromMs(parseMs(raw)));
}

function repository(value: unknown, i: number): Checked<MachineRepository> {
  const where = `repositories[${i}]`;
  if (!isMapping(value)) return invalid(`${where} must be a mapping`);
  const known = only(value, REPOSITORY_KEYS, where);
  if (!known.ok) return known;
  const repoPath = path(value.path, `${where}.path`);
  if (!repoPath.ok) return repoPath;
  const enabled = machineStages(value.stages, `${where}.stages`);
  if (!enabled.ok) return enabled;
  const followupSince = since(value.followup_since, `${where}.followup_since`);
  if (!followupSince.ok) return followupSince;
  const owner = flag(value.owner, `${where}.owner`, true);
  if (!owner.ok) return owner;
  const proof = value.owner_release_proof;
  if (
    proof !== undefined &&
    proof !== null &&
    (typeof proof !== "string" ||
      proof.length > 2_048 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{59}\.[A-Za-z0-9_-]{86}$/.test(proof))
  )
    return invalid(
      `${where}.owner_release_proof must be the proof printed by jig hub release-owner`,
    );
  return ok({
    path: repoPath.value,
    stages: enabled.value,
    followupSince: followupSince.value,
    owner: owner.value,
    ...(typeof proof === "string" ? { ownerReleaseProof: proof } : {}),
  });
}

/** The repositories, each path listed once. */
export function machineRepositoryList(
  value: unknown,
): Checked<MachineRepository[]> {
  const raw = list(value, "repositories");
  if (!raw.ok) return raw;
  const read = each(raw.value, repository);
  if (!read.ok) return read;
  return distinct(read.value, (r) => r.path, "a repository");
}

/** The host's credential settings, the accounts validated against them and the worker roles. */
export function accountSettings(top: Record<string, unknown>): Checked<{
  accounts: MachineAccount[];
  credentials: CredentialSettings;
  workers?: WorkersSettings;
}> {
  const credentials = credentialSettings(top);
  if (!credentials.ok) return credentials;
  const accounts = machineAccounts(
    top.accounts,
    credentials.value,
    DEFAULT_MAX_PER_ACCOUNT,
  );
  if (!accounts.ok) return accounts;
  const workers = workersSettings(top.workers, accounts.value);
  if (!workers.ok) return workers;
  return ok({
    accounts: accounts.value,
    credentials: credentials.value,
    ...(workers.value === undefined ? {} : { workers: workers.value }),
  });
}

/** The platform's default session runtime. */
function defaultRuntime(): "orca" | "process" {
  return ["linux", "darwin"].includes(process.platform) ? "process" : "orca";
}

/**
 * The process section as far as kept code reads it, leniently: a value the
 * dispatcher's reader would refuse is left out here, never refused.
 */
function lenientProcess(
  value: unknown,
  credentialEnv: string[],
): Checked<MachineProcess | undefined> {
  const pathValue = isMapping(value) ? value.path : undefined;
  if (pathValue !== undefined && !isSearchPath(pathValue))
    return invalid("process.path must contain only absolute directories");
  if (pathValue === undefined && credentialEnv.length === 0)
    return ok(undefined);
  return ok({
    ...(pathValue === undefined ? {} : { path: pathValue }),
    ...(credentialEnv.length === 0 ? {} : { credentialEnv }),
  });
}

/** The session runtime: the platform's default when absent, else `orca` or `process`. */
function runtimeOf(value: unknown): Checked<"orca" | "process"> {
  if (value === undefined || value === null) return ok(defaultRuntime());
  if (value === "orca" || value === "process") return ok(value);
  return invalid("runtime must be orca or process");
}

/**
 * The values of a machine file's text, read leniently: the keys kept code
 * reads are validated, every other key is left alone.
 */
function parseMachineFileValues(
  values: unknown,
  where: string,
): Checked<MachineFile> {
  const top = values ?? {};
  if (!isMapping(top)) return invalid(`${where} must be a mapping`);
  const serve = servedPeople(top.serve);
  if (!serve.ok) return serve;
  const repositories = machineRepositoryList(top.repositories);
  if (!repositories.ok) return repositories;
  const defaults = serveDefaults(top.serve_defaults, repositories.value);
  if (!defaults.ok) return defaults;
  const accounts = accountSettings(top);
  if (!accounts.ok) return accounts;
  const runtime = runtimeOf(top.runtime);
  if (!runtime.ok) return runtime;
  const processSection = lenientProcess(
    top.process,
    accounts.value.credentials.credentialEnv,
  );
  if (!processSection.ok) return processSection;
  return ok({
    path: where,
    runtime: runtime.value,
    ...(processSection.value === undefined
      ? {}
      : { process: processSection.value }),
    serve: serve.value,
    serveDefaults: defaults.value,
    repositories: repositories.value,
    ...accounts.value,
  });
}

/** The machine file's text, decoded; `file` names it in reasons. */
export function decodeMachineYaml(
  raw: string,
  file: string,
): Outcome<unknown, "unreadable"> {
  try {
    return ok(load(raw));
  } catch (error) {
    return failed(
      "unreadable",
      `${file} is not YAML: ${(error as Error).message.split("\n")[0]}`,
      error,
    );
  }
}

/** The machine file's text, already read, parsed and validated; `file` names it in reasons. */
export function parseMachineFileText(
  raw: string,
  file: string,
): Outcome<MachineFile, MachineFileCode> {
  const values = decodeMachineYaml(raw, file);
  if (!values.ok) return values;
  const config = parseMachineFileValues(values.value, file);
  if (!config.ok) return invalid(`${file}: ${config.failure.reason}`);
  return config;
}

/** The text of the machine file at `file`; `null` when there is none, `unreadable` when it cannot be read. */
export function readMachineText(
  file: string,
): Outcome<string | null, "unreadable"> {
  try {
    return ok(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok(null);
    return failed(
      "unreadable",
      `${file} cannot be read: ${(error as Error).message}`,
      error,
    );
  }
}

/**
 * The machine file, or `null` when there is none. A file that cannot be read
 * or is not YAML is `unreadable`; one whose values do not validate is
 * `invalid`. Each reason begins with the file's path.
 */
export function readMachineFile(
  file: string = machineFilePath(),
): Outcome<MachineFile | null, MachineFileCode> {
  const raw = readMachineText(file);
  if (!raw.ok) return raw;
  return raw.value === null ? ok(null) : parseMachineFileText(raw.value, file);
}
