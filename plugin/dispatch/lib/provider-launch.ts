/**
 * The wrapper's part of a launch: the machine file it reads once, the
 * credential a provider account's launch resolves before the stage starts,
 * the pass's environment that carries it, and the recorded text that must
 * not.
 *
 * The wrapper reads the machine file once for every launch. A file that
 * does not read starts nothing, since the names no pass may carry
 * (`credential_env`) are then unknown; the names it reads are held for the
 * launch (`provider-held.ts`) and every environment the launch builds
 * removes them. The tick stamps a provider account's launch record with
 * what its wrapper needs that is no secret (`stampProvider`): the provider,
 * the harness, the base URL and the account's identity. The wrapper finds
 * the account the record names with that identity in the file it read and
 * resolves its credential, once per launch (`provider-credential.ts`); the
 * tick never runs the credential command. A refusal holds the account and
 * starts nothing. With the credential resolved, an OpenCode Go account's
 * usage windows are read (`usage-windows.ts`): a spent one parks the account
 * and starts nothing. A headless stage runs under a separate supervisor, so the
 * wrapper hands the value to it in the supervisor's own environment
 * (`CREDENTIAL_HANDOFF`), and the withheld names beside it
 * (`WITHHELD_HANDOFF`), which the supervisor removes from its environment as
 * it starts. Both processes hold the value for the launch, so each mask
 * they apply (the stage's output as it streams, the output spool, the
 * transcript copy, the closing report) replaces it, and the stage's kept
 * output is redacted for it before the exit is recorded. Closing the launch
 * (`endLaunch`) forgets it.
 */
import { codexResponsesConfig } from "../../shared/agent-harness/codex.ts";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { redactExact } from "../../shared/credentials.ts";
import { Defect, swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { git, gitIdentityEnv } from "../../shared/proc.ts";
import { currentIso } from "../../shared/time.ts";
import { realPath } from "../../shared/worktree-hooks.ts";
import { dirname, resolve } from "node:path";
import { passEnvironment, providerPassEnvironment } from "./accounts.ts";
import {
  isDrive,
  isInteractive,
  type LaunchRecord,
  recordExit,
} from "./launches.ts";
import type { WrapperRefusal } from "./cancellation.ts";
import type { StartupFailure } from "./session-startup.ts";
import {
  type MachineAccount,
  type MachineConfig,
  type MachineConfigCode,
  readMachineConfig,
} from "./machine-config.ts";
import {
  providerAllowedHosts,
  providerHold,
} from "../../shared/machine-file/provider-account.ts";
import {
  type HeldFailure,
  heldRefusal,
  resolveCredential,
  type CredentialCode,
} from "./provider-credential.ts";
import {
  credentialCommandRevision,
  commandResolved,
  holdForCredentialCommand,
} from "./credential-state.ts";
import {
  credentialEnvOf,
  withheldNames,
} from "../../shared/machine-file/credential-env.ts";
import {
  CREDENTIAL_HANDOFF,
  WITHHELD_HANDOFF,
  withoutVariables,
} from "../../shared/machine-file/provider-environment.ts";
import {
  closeLaunch,
  heldCredential,
  heldWithheld,
  holdCredential,
  openLaunch,
} from "./provider-held.ts";
import { giveBackLaunch } from "./provider-spend.ts";
import {
  claimAccountDirectory,
  materializeProviderPinFiles,
  mirrorHostFiles,
} from "./provider-transcripts.ts";
import { provisionProviderPlugin } from "./provider-claude-plugin.ts";
import { materializeProviderSkills } from "./provider-skills.ts";
import { provisionWorkspaceTrust } from "./provider-workspace-trust.ts";
import { forgetEscapedForms } from "./transcript-copy.ts";
import type { Ran } from "./run-stage.ts";
import { type UsageGateOptions, usageGate } from "./usage-windows.ts";

/** The record's part of a provider account's launch; `undefined` for a subscription account. */
function providerRecordOf(
  account: Pick<MachineAccount, "identity" | "provider">,
): LaunchRecord["provider"] {
  const provider = account.provider;
  if (provider === undefined) return undefined;
  const allowedHosts = providerAllowedHosts(provider);
  return {
    provider: provider.provider,
    harness: provider.harness,
    ...(provider.protocol === undefined ? {} : { protocol: provider.protocol }),
    baseUrl: provider.baseUrl,
    ...(allowedHosts.length === 0 ? {} : { allowedHosts }),
    identity: account.identity,
    ...(provider.model === undefined ? {} : { model: provider.model }),
    ...(provider.contextWindow === undefined
      ? {}
      : { contextWindow: provider.contextWindow }),
  };
}

/** The absolute Git common directory of `path`, the identity every worktree of one repository shares. */
async function gitCommonDir(
  path: string,
): Promise<Outcome<string, "workspace">> {
  const common = await git(
    ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { env: gitIdentityEnv(), stderr: "pipe", timeoutSec: 10 },
  );
  if (common.code !== 0 || common.timedOut)
    return failed(
      "workspace",
      `the Git common directory for ${path} could not be read`,
    );
  return ok(realPath(resolve(common.stdout.trim())));
}

/** The primary checkout Git associates with `path`, including from a linked worktree. */
async function primaryCheckout(
  path: string,
): Promise<Outcome<string, "workspace">> {
  const common = await gitCommonDir(path);
  return common.ok ? ok(dirname(common.value)) : common;
}

/**
 * The paths a Claude Code launch needs trusted: the primary checkout, and the
 * workspace only when it is not a linked worktree of that checkout. Claude
 * Code resolves a linked worktree's trust to its primary checkout root, so a
 * fresh worktree path never needs its own entry; a workspace whose primary
 * checkout cannot be read, or differs, is checked on its own.
 */
async function launchTrustPaths(
  primary: string,
  workspace: string | undefined,
): Promise<readonly string[]> {
  if (workspace === undefined) return [primary];
  const [own, shared] = await Promise.all([
    gitCommonDir(workspace),
    gitCommonDir(primary),
  ]);
  if (own.ok && shared.ok && own.value === shared.value) return [primary];
  return [primary, workspace];
}

/** Stamp `record` with its account's provider launch, or leave it a subscription account's. */
export function stampProvider(
  record: LaunchRecord,
  account: Pick<MachineAccount, "identity" | "provider">,
): void {
  const provider = providerRecordOf(account);
  if (provider === undefined) delete record.provider;
  else record.provider = provider;
}

type Readable = () => Outcome<MachineConfig | null, MachineConfigCode>;

type LaunchCode = WrapperRefusal;

/** Whether the stage may start, or why not, marked when the account's park or hold could not be written. */
type LaunchOutcome =
  | { ok: true; value: undefined }
  | { ok: false; failure: HeldFailure<LaunchCode> };

/** What the usage read before a launch is handed besides the account: a test's `fetch` and budget record. */
export type UsageDeps = Pick<UsageGateOptions, "fetchImpl" | "governor">;

type ProviderLaunchRecord = LaunchRecord & {
  provider: NonNullable<LaunchRecord["provider"]>;
};

/** Whether the account still has a verified route before its harness reads it. */
function hasVerifiedRoute(account: MachineAccount | undefined): boolean {
  return account?.provider !== undefined && providerHold(account) === null;
}

function sameHostList(
  actual: readonly string[],
  admitted: readonly string[] | undefined,
  required: boolean,
): boolean {
  if (admitted === undefined) return !required;
  return (
    actual.length === admitted.length &&
    actual.every((host, i) => admitted[i] === host)
  );
}

function sameProviderRoute(
  provider: NonNullable<MachineAccount["provider"]>,
  admitted: ProviderLaunchRecord["provider"],
): boolean {
  return (
    provider.harness === admitted.harness &&
    provider.protocol === admitted.protocol &&
    provider.baseUrl === admitted.baseUrl &&
    provider.provider === admitted.provider &&
    sameHostList(
      providerAllowedHosts(provider),
      admitted.allowedHosts,
      provider.protocol !== undefined,
    )
  );
}

/** The machine file's account `record` was admitted on, as its canonical launch fields still describe it; `undefined` when it is no longer that account. */
function admittedAccount(
  record: ProviderLaunchRecord,
  machine: MachineConfig,
): MachineAccount | undefined {
  const account = machine.accounts.find((a) => a.name === record.account);
  const provider = account?.provider;
  // The canonical launch fields: what the stage's environment is built from.
  if (provider === undefined || !hasVerifiedRoute(account)) return undefined;
  const admitted = record.provider;
  return sameProviderRoute(provider, admitted) &&
    account?.identity === admitted.identity &&
    provider.model === admitted.model &&
    provider.contextWindow === admitted.contextWindow &&
    account?.configDir === record.configDir
    ? account
    : undefined;
}

/** A failed command holds the account, marked when its hold could not be written. */
function unresolved(
  account: MachineAccount,
  failure: { code: CredentialCode; reason: string },
): LaunchOutcome {
  const { code, reason } = failure;
  if (code === "unreachable") return { ok: false, failure };
  try {
    holdForCredentialCommand(account, failure);
    return heldRefusal(code, reason, true);
  } catch (error) {
    swallow(
      error,
      "the failed credential command's hold could not be recorded",
    );
    return heldRefusal(code, reason, false);
  }
}

function provisionProfileTrust(
  name: string,
  configDir: string,
  mode: NonNullable<
    ReturnType<typeof harnessNamed>
  >["environment"]["workspaceTrust"],
  trustPaths: readonly string[],
): string | null {
  if (mode === undefined) return null;
  const trust = provisionWorkspaceTrust(configDir, mode, trustPaths);
  return trust.ok ? null : `${name}: ${trust.failure.reason}`;
}

/**
 * Before the stage starts, write what the account's harness reads from its
 * profile: the provider-pin files (OpenCode 2.x's global policies), the
 * host's files it copies (Git's default ignore and attributes files),
 * Jig's skill definitions, Jig's plugin registration (Claude Code's
 * `jig@jig` profile files) and workspace trust (Claude Code's `.claude.json`).
 * Why it could not, or `null`; the launch fails closed on any of them.
 */
function writeProfile(
  name: string,
  account: Pick<MachineAccount, "vendor" | "configDir" | "provider">,
  provider: string,
  headless: boolean,
  trustPaths: readonly string[],
): string | null {
  const environment = harnessNamed(account.vendor)?.environment;
  if (environment === undefined) return null;
  if (!writeProviderPin(account, provider, headless))
    return `${name}'s provider pin files could not be written`;
  const hostFiles = environment.hostFiles?.(process.env);
  const mirrored =
    hostFiles === undefined
      ? null
      : mirrorHostFiles(account.configDir, hostFiles);
  if (mirrored !== null)
    return `${name}'s copies of the host files its harness reads could not be written: ${mirrored}`;
  if (environment.skillsDirectory !== undefined) {
    const skills = materializeProviderSkills(
      account.configDir,
      environment.skillsDirectory,
    );
    if (!skills.ok) return `${name}: ${skills.failure.reason}`;
  }
  if (environment.providerPlugin !== undefined) {
    const plugin = provisionProviderPlugin(
      account.configDir,
      environment.providerPlugin,
    );
    if (!plugin.ok) return `${name}: ${plugin.failure.reason}`;
  }
  return provisionProfileTrust(
    name,
    account.configDir,
    environment.workspaceTrust,
    trustPaths,
  );
}

function writeProviderPin(
  account: Pick<MachineAccount, "vendor" | "configDir" | "provider">,
  provider: string,
  headless: boolean,
): boolean {
  const route = account.provider;
  if (route?.protocol === "openai-responses" && route.baseUrl !== null)
    return materializeProviderPinFiles(
      account.configDir,
      { "config.toml": codexResponsesConfig(route.baseUrl) },
      true,
    );
  const files = harnessNamed(account.vendor)?.environment.providerPinFiles(
    provider,
    headless,
  );
  return files == null || materializeProviderPinFiles(account.configDir, files);
}

/**
 * Resolve a provider launch's credential from the machine file `machine`
 * the wrapper read, before its stage starts. A failed command holds the
 * account. Every failure prevents the stage from starting.
 */
async function resolveLaunchCredential(
  record: ProviderLaunchRecord,
  machine: MachineConfig | null,
  usage: UsageDeps,
): Promise<LaunchOutcome> {
  const account =
    machine === null ? undefined : admittedAccount(record, machine);
  if (machine === null || account?.provider === undefined)
    return failed(
      "changed",
      `${record.account} is no longer the provider account the launch was admitted on`,
    );
  const revision = credentialCommandRevision(account);
  const value = await resolveCredential(
    machine.credentials,
    account.provider.credential,
    credentialEnvOf(machine),
    record.workspace?.path,
  );
  if (!value.ok) return unresolved(account, value.failure);
  try {
    commandResolved(account, undefined, revision);
  } catch (error) {
    swallow(error, "the resolved credential command could not be recorded");
  }
  holdCredential(record.id, value.value);
  // Before the first stage writes a session there: only a directory Jig marks has its sessions removed.
  if (!claimAccountDirectory(account.configDir))
    return failed(
      "changed",
      `${record.account}'s provider directory cannot be claimed as Jig-owned`,
    );
  const trustMode = harnessNamed(account.vendor)?.environment.workspaceTrust;
  let trustPaths: readonly string[] = [];
  if (trustMode !== undefined) {
    const primary = await primaryCheckout(record.repoPath);
    if (!primary.ok) return failed("changed", primary.failure.reason);
    trustPaths = await launchTrustPaths(primary.value, record.workspace?.path);
  }
  const profile = writeProfile(
    record.account,
    account,
    account.provider.provider,
    !isInteractive(record),
    trustPaths,
  );
  if (profile !== null) return failed("changed", profile);
  // A plan whose usage windows are read is parked here when one is spent.
  return usageGate(account, value.value, {
    ...usage,
    wallBackoffMs: machine.wallBackoffMs,
  });
}

/**
 * Read the machine file once and open the launch on it: the names no pass
 * may carry, and a provider account's credential.
 */
async function openOnMachine(
  record: LaunchRecord,
  readMachine: Readable,
  usage: UsageDeps,
): Promise<LaunchOutcome> {
  const machine = readMachine();
  const admittedWithheld = record.credentialEnv;
  const withheld =
    machine.ok && machine.value !== null
      ? [
          ...new Set([
            ...(admittedWithheld ?? []),
            ...withheldNames(machine.value),
          ]),
        ]
      : admittedWithheld;
  // Subscription launches never resolve a provider credential. A legacy
  // record without its admitted list cannot prove which inherited variables
  // must be withheld when the machine file cannot be read.
  if (record.provider === undefined) {
    if (withheld === undefined)
      return failed(
        "changed",
        "the machine file does not read and this legacy subscription launch has no admitted credential variable list",
      );
    openLaunch(record.id, withheld);
    return ok(undefined);
  }
  if (withheld === undefined)
    return failed(
      "changed",
      "the machine file does not read and this legacy provider launch has no admitted credential variable list",
    );
  if (!machine.ok)
    return failed(
      "changed",
      `the machine file does not read (${machine.failure.reason}), so the variables no pass may carry are unknown`,
    );
  if (machine.value === null)
    return failed(
      "changed",
      "the machine file is absent, so the variables no pass may carry are unknown",
    );
  openLaunch(record.id, withheld);
  const provider = record.provider;
  if (provider === undefined) return ok(undefined);
  return resolveLaunchCredential({ ...record, provider }, machine.value, usage);
}

/** The startup failure a refusal is, where it is the account's: a spent window is its quota, a refused key its sign-in. */
const STARTUP_OF_REFUSAL: Partial<Record<LaunchCode, StartupFailure>> = {
  "rate-limited": "quota",
  unauthorized: "sign-in",
};

/**
 * In the wrapper: read the machine file and, for a provider account's
 * launch, resolve its credential and read its usage windows; when any of it
 * fails, record the exit (nothing started) and settle the launch's claim
 * with `settle`. Whether the stage may start.
 *
 * The exit is the wrapper's, marked `beforeStage` with the refusal's class
 * (`wrapperRefused`), and, where the account refused it, the startup failure
 * that says so: no stage ran, so no reader takes its code for a drive's exit
 * (`refusedBeforeStage`). A refusal that parks or holds the account spends no
 * attempt (`parkedBeforeStage`) and the work is launched again once the park
 * or hold lets it; one whose park or hold could not be written is marked
 * `wallUnrecorded`, which keeps the account closed until a person clears it.
 */
export async function launchCredential(
  record: LaunchRecord,
  settle: () => Promise<void>,
  readMachine: Readable = () => readMachineConfig(),
  usage: UsageDeps = {},
): Promise<boolean> {
  const opened = await openOnMachine(record, readMachine, usage);
  if (opened.ok) return true;
  closeLaunch();
  console.error(
    `jig dispatch run: ${opened.failure.code}: ${opened.failure.reason}; nothing started`,
  );
  const startup = STARTUP_OF_REFUSAL[opened.failure.code];
  recordExit(record.id, {
    at: currentIso(),
    code: 2,
    signal: null,
    beforeStage: true,
    wrapperRefused: opened.failure.code,
    ...(startup === undefined ? {} : { startup }),
    ...(opened.failure.wallUnrecorded === true
      ? { wallUnrecorded: true as const }
      : {}),
  });
  // Nothing started: the day's room it reserved goes back.
  giveBackLaunch(record);
  await settle();
  return false;
}

/** The names no pass of `record` may carry, as its wrapper read them; a launch this process never opened is a defect. */
function withheldOf(record: { id: string }): readonly string[] {
  const names = heldWithheld(record.id);
  if (names === null)
    throw new Defect(
      `${record.id} reached its stage without its wrapper reading the machine file`,
    );
  return names;
}

/**
 * The environment of the wrapper's supervisor of the launch `record`: the
 * wrapper's own, without the credential command's variables
 * (`credential_env`), with their names in `WITHHELD_HANDOFF` and with the
 * resolved credential where it holds one.
 */
export function supervisorEnvironment(
  record: { id: string },
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (value !== undefined) env[name] = value;
  const withheld = withheldOf(record);
  withoutVariables(env, [CREDENTIAL_HANDOFF, WITHHELD_HANDOFF, ...withheld]);
  env[WITHHELD_HANDOFF] = withheld.join(",");
  const value = heldCredential(record.id);
  if (value !== null) env[CREDENTIAL_HANDOFF] = value;
  return env;
}

/** In the supervisor of the launch `id`: open the launch with what its wrapper handed over, taken out of this process's environment. */
export function takeHandedCredential(id: string): void {
  const value = process.env[CREDENTIAL_HANDOFF];
  const names = process.env[WITHHELD_HANDOFF] ?? "";
  delete process.env[CREDENTIAL_HANDOFF];
  delete process.env[WITHHELD_HANDOFF];
  openLaunch(
    id,
    names.split(",").filter((name) => name !== ""),
  );
  if (value === undefined || value === "") return;
  holdCredential(id, value);
}

/** Close the launch this process holds: its credential and every secret remembered for it are forgotten. */
export function endLaunch(): void {
  closeLaunch();
  forgetEscapedForms();
}

/**
 * The environment a launch's stage runs in: a subscription account's as
 * `passEnvironment` gives it, a provider account's with its resolved
 * credential (`providerPassEnvironment`), each without the names its
 * wrapper read as withheld.
 */
export function stageEnvironment(
  base: Record<string, string | undefined>,
  record: LaunchRecord,
  endpointOverride?: string,
): Record<string, string> {
  const withheld = withheldOf(record);
  if (record.provider === undefined)
    return passEnvironment(base, record, withheld);
  const held = heldCredential(record.id);
  if (held === null)
    throw new Defect(
      `${record.id} is a provider account's launch and reached its stage with no resolved credential`,
    );
  return providerPassEnvironment(
    base,
    record,
    record.provider,
    held,
    withheld,
    !isDrive(record) && !isInteractive(record),
    endpointOverride,
  );
}

/** The exact secrets the stage of `record` must never print through: its resolved credential, where this process holds one. */
export function stageSecrets(record: { id: string }): string[] {
  const held = heldCredential(record.id);
  return held === null ? [] : [held];
}

/** `ran` with the launch's credential and every exact secret this process holds replaced in the text it keeps. */
export function redactedRan(
  ran: Ran,
  record: { id: string },
  extraSecrets: readonly string[] = [],
): Ran {
  const mark = "<redacted>";
  const secrets = [...stageSecrets(record), ...extraSecrets];
  const out: Ran = { ...ran };
  for (const key of [
    "output",
    "errors",
    "startupOutput",
    "said",
    "head",
  ] as const) {
    const text = ran[key];
    if (text !== undefined) out[key] = redactExact(text, mark, secrets);
  }
  return out;
}
