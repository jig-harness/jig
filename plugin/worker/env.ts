/**
 * Worker environment isolation, bounded credential resolution, isolated
 * profile materialization, per-launch redirect-guard forwarder, and secret
 * redaction. Reuses Jig's dispatch provider-isolation stack and layers a
 * broader secret-name strip so parent connector secrets never reach a worker.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  passEnvironment,
  providerLaunchOf,
  providerPassEnvironment,
} from "../dispatch/lib/accounts.ts";
import {
  credentialEnvOf,
  withheldNames,
} from "../shared/machine-file/credential-env.ts";
import {
  commandResolved,
  credentialCommandRevision,
  holdForCredentialCommand,
} from "../dispatch/lib/credential-state.ts";
import type {
  MachineAccount,
  MachineConfig,
} from "../dispatch/lib/machine-config.ts";
import { resolveCredential } from "../dispatch/lib/provider-credential.ts";
import {
  applyLaunchForwarder,
  type LaunchForwarder,
  startLaunchForwarder,
} from "../dispatch/lib/provider-forwarder.ts";
import { provisionProviderPlugin } from "../dispatch/lib/provider-claude-plugin.ts";
import { materializeProviderSkills } from "../dispatch/lib/provider-skills.ts";
import {
  claimAccountDirectory,
  materializeProviderPinFiles,
  mirrorHostFiles,
} from "../dispatch/lib/provider-transcripts.ts";
import { statePath } from "../dispatch/lib/state.ts";
import { usageGate } from "../dispatch/lib/usage-windows.ts";
import { stateRoot as dispatchStateRoot } from "../dispatch/receipts.ts";
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { codexResponsesConfig } from "../shared/agent-harness/codex.ts";
import {
  harnessNamed,
  type HarnessName,
} from "../shared/agent-harness/index.ts";
import {
  OPENCODE_CONFIG_CONTENT,
  opencode,
} from "../shared/agent-harness/opencode.ts";
import { redactExact, rememberSecret } from "../shared/credentials.ts";
import { swallow } from "../shared/errors.ts";
import {
  SESSION_VARIABLE,
  WORKER_CHILD_VARIABLE,
} from "../shared/launched-session.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { openCodePolicyFor } from "./tools.ts";
import type { RefusalCode, WorkerMode } from "./types.ts";

/** Hard ceiling for worker credential lookups (30s) so a stalled store never hangs a fan-out. */
const WORKER_CREDENTIAL_TIMEOUT_MS = 30_000;

/**
 * Broad secret-shaped environment variable filter applied on top of
 * `provider-environment.ts` so parent connector tokens/secrets never reach a
 * worker process, whatever their letter case.
 */
const SECRET_NAME_RE =
  /(^|_)(TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PASSPHRASE|CREDENTIAL|CREDENTIALS|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|AGE_KEY|KEY|AUTH|PWD|ASKPASS|PGPASSFILE|COOKIE|JWT|BEARER)(_|$)/;

/** Strip every variable whose name looks like a personal/connector secret or parent session marker. */
export function stripSecretNamedVariables(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (SECRET_NAME_RE.test(upper)) continue;
    if (upper.startsWith("CLAUDE_CODE_")) continue;
    // A child harness must not inherit a stale parent-session marker: the
    // parent session stays on the worker's manifest and in
    // `workers/telemetry.jsonl`, never in the environment it hands down.
    if (upper === SESSION_VARIABLE) continue;
    out[name] = value;
  }
  // Marks the child so a nested worker never reads the inherited launch as
  // its parent.
  out[WORKER_CHILD_VARIABLE] = "1";
  return out;
}

/**
 * Replace every exact secret value (raw and JSON-escaped forms) as well as any
 * process-remembered secrets (`rememberSecret`) with `<redacted>`.
 */
export function redactWorkerText(
  text: string,
  secrets: readonly string[],
): string {
  const expanded: string[] = [];
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    expanded.push(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped !== secret && jsonEscaped.length >= 8)
      expanded.push(jsonEscaped);
  }
  return redactExact(text, "<redacted>", expanded);
}

export interface PreparedWorkerLaunch {
  readonly env: Record<string, string>;
  readonly argv: string[];
  readonly secrets: readonly string[];
  readonly forwarder: LaunchForwarder | null;
  stop(): Promise<void>;
}

export interface PrepareWorkerInput {
  account: MachineAccount;
  machine: MachineConfig;
  mode: WorkerMode;
  tools: readonly string[] | null;
  argv: string[];
  cwd: string;
  repoRoot?: string;
  dispatchRoot?: string;
  /** Per-brief isolated config directory under the run state dir (used for OpenCode ro/tool policies). */
  briefConfigDir: string;
  baseEnv?: Record<string, string | undefined>;
  onForwarderRefusal?: (reason: string) => void;
}

function writeAccountPinFiles(
  account: MachineAccount,
  route: NonNullable<MachineAccount["provider"]>,
  environment: NonNullable<ReturnType<typeof harnessNamed>>["environment"],
): string | null {
  if (route.protocol === "openai-responses" && route.baseUrl !== null) {
    const okPin = materializeProviderPinFiles(
      account.configDir,
      { "config.toml": codexResponsesConfig(route.baseUrl) },
      true,
    );
    return okPin
      ? null
      : `${account.name}'s Codex provider config could not be written`;
  }
  const files = environment.providerPinFiles(route.provider, true);
  if (files != null && !materializeProviderPinFiles(account.configDir, files))
    return `${account.name}'s provider pin files could not be written`;
  return null;
}

function materializeAccountAssets(
  account: MachineAccount,
  environment: NonNullable<ReturnType<typeof harnessNamed>>["environment"],
  baseEnv: Record<string, string | undefined>,
): string | null {
  const hostFiles = environment.hostFiles?.(baseEnv);
  if (hostFiles !== undefined) {
    const mirrored = mirrorHostFiles(account.configDir, hostFiles);
    if (mirrored !== null)
      return `${account.name}'s mirrored host files could not be written: ${mirrored}`;
  }
  if (environment.skillsDirectory !== undefined) {
    const skills = materializeProviderSkills(
      account.configDir,
      environment.skillsDirectory,
    );
    if (!skills.ok) return `${account.name}: ${skills.failure.reason}`;
  }
  if (environment.providerPlugin !== undefined) {
    const plugin = provisionProviderPlugin(
      account.configDir,
      environment.providerPlugin,
    );
    if (!plugin.ok) return `${account.name}: ${plugin.failure.reason}`;
  }
  return null;
}

function materializeAccountProfile(
  account: MachineAccount,
  baseEnv: Record<string, string | undefined>,
): string | null {
  const route = account.provider;
  if (route === undefined) return null;
  if (!claimAccountDirectory(account.configDir))
    return `${account.name}'s provider directory cannot be claimed as Jig-owned`;
  const environment = harnessNamed(account.vendor)?.environment;
  if (environment === undefined) return null;
  return (
    writeAccountPinFiles(account, route, environment) ??
    materializeAccountAssets(account, environment, baseEnv)
  );
}

function writeIsolatedOpenCodeConfig(
  briefConfigDir: string,
  account: MachineAccount,
  policyJson: string,
  baseEnv: Record<string, string | undefined>,
): string | null {
  try {
    mkdirSync(briefConfigDir, { recursive: true, mode: 0o700 });
    if (!claimAccountDirectory(briefConfigDir))
      return `${account.name}'s isolated OpenCode worker directory could not be claimed`;
    const policyFile = join(briefConfigDir, "opencode", "opencode.json");
    mkdirSync(dirname(policyFile), { recursive: true, mode: 0o700 });
    writeFileSync(policyFile, policyJson, { mode: 0o600 });
    const hostFiles = harnessNamed(opencode.name)?.environment.hostFiles?.(
      baseEnv,
    );
    if (hostFiles !== undefined) {
      // `hostFiles` keys are `config/git/ignore` etc.; remap directly under `briefConfigDir/git/...`.
      const remapped: Record<string, string> = {};
      for (const [rel, src] of Object.entries(hostFiles)) {
        remapped[rel.replace(/^config[\\/]/, "")] = src;
      }
      const mirrored = mirrorHostFiles(briefConfigDir, remapped);
      if (mirrored !== null) return mirrored;
    }
    return null;
  } catch (error) {
    return `${account.name}'s isolated OpenCode worker policy could not be written: ${(error as Error).message}`;
  }
}

function readCredentialRevisionBestEffort(
  account: MachineAccount,
  dispatchRoot: string,
): number | undefined {
  if (!existsSync(statePath(dispatchRoot))) return undefined;
  try {
    return credentialCommandRevision(account, dispatchRoot);
  } catch (error) {
    swallow(error, "worker credential revision read failed");
    return undefined;
  }
}

async function resolveWorkerCredential(
  account: MachineAccount,
  route: NonNullable<MachineAccount["provider"]>,
  machine: MachineConfig,
  baseEnv: Record<string, string | undefined>,
  untrustedDirs: readonly string[],
  dispatchRoot: string,
): Promise<Outcome<string, RefusalCode>> {
  const credentials = machine.credentials;
  const boundedCredentials =
    credentials === undefined
      ? undefined
      : {
          ...credentials,
          credentialTimeoutMs: Math.min(
            credentials.credentialTimeoutMs,
            WORKER_CREDENTIAL_TIMEOUT_MS,
          ),
        };
  const hasStateDb = existsSync(statePath(dispatchRoot));
  const revision = readCredentialRevisionBestEffort(account, dispatchRoot);
  const resolved = await resolveCredential(
    boundedCredentials,
    route.credential,
    credentialEnvOf(machine, baseEnv),
    untrustedDirs,
  );
  if (!resolved.ok) {
    if (resolved.failure.code !== "unreachable" && hasStateDb) {
      try {
        holdForCredentialCommand(account, resolved.failure, dispatchRoot);
      } catch (error) {
        swallow(error, "worker credential-command hold could not be recorded");
      }
    }
    return failed(
      "provider-held",
      `${account.name} credential lookup failed (${resolved.failure.code}): ${resolved.failure.reason}`,
    );
  }
  if (hasStateDb && revision !== undefined) {
    try {
      commandResolved(account, dispatchRoot, revision);
    } catch (error) {
      swallow(error, "worker credential resolution could not be recorded");
    }
  }
  return ok(resolved.value);
}

function applyHarnessWorkerEnv(
  input: PrepareWorkerInput,
  launch: NonNullable<ReturnType<typeof providerLaunchOf>>,
  endpointOverride: string | undefined,
  baseEnv: Record<string, string | undefined>,
  env: Record<string, string>,
): string | null {
  if (input.account.vendor === claudeCode.name) {
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    return null;
  }
  const policy = openCodePolicyFor(input.account.vendor, {
    provider: launch.provider,
    baseUrl: endpointOverride ?? launch.baseUrl,
    mode: input.mode,
    tools: input.tools,
  });
  if (policy === null) return null;
  const policyErr = writeIsolatedOpenCodeConfig(
    input.briefConfigDir,
    input.account,
    policy.globalPolicyJson,
    baseEnv,
  );
  if (policyErr !== null) return policyErr;
  env.XDG_CONFIG_HOME = input.briefConfigDir;
  env[OPENCODE_CONFIG_CONTENT] = policy.inlineConfigJson;
  return null;
}

async function finalizeProviderLaunch(params: {
  input: PrepareWorkerInput;
  launch: NonNullable<ReturnType<typeof providerLaunchOf>>;
  secret: string;
  secrets: readonly string[];
  cleanedBase: Record<string, string | undefined>;
  baseEnv: Record<string, string | undefined>;
  withheld: readonly string[];
  forwarder: LaunchForwarder | null;
}): Promise<Outcome<PreparedWorkerLaunch, RefusalCode>> {
  const {
    input,
    launch,
    secret,
    secrets,
    cleanedBase,
    baseEnv,
    withheld,
    forwarder,
  } = params;
  try {
    const endpointOverride =
      forwarder !== null && forwarder.mode === "env"
        ? forwarder.url
        : undefined;
    const env = providerPassEnvironment(
      cleanedBase,
      {
        vendor: input.account.vendor as HarnessName,
        configDir: input.account.configDir,
      },
      launch,
      secret,
      withheld,
      true,
      endpointOverride,
    );
    const harnessErr = applyHarnessWorkerEnv(
      input,
      launch,
      endpointOverride,
      baseEnv,
      env,
    );
    if (harnessErr !== null) {
      await forwarder?.stop();
      return failed("provider-held", harnessErr);
    }
    const applied = applyLaunchForwarder(
      [...input.argv],
      env,
      forwarder,
      false,
    );
    return ok({
      env: applied.env,
      argv: applied.argv,
      secrets,
      forwarder,
      stop: async () => {
        await forwarder?.stop();
      },
    });
  } catch (error) {
    await forwarder?.stop();
    throw error;
  }
}

/**
 * Resolve credentials (for provider accounts, bounded to 30s), check OpenCode
 * Go usage windows, materialize isolated harness profiles, start the per-launch
 * loopback redirect-guard forwarder when applicable, and build the stripped
 * child environment and argv.
 */
export async function prepareWorkerLaunch(
  input: PrepareWorkerInput,
): Promise<Outcome<PreparedWorkerLaunch, RefusalCode | "launch-failed">> {
  const { account, machine } = input;
  const baseEnv = input.baseEnv ?? process.env;
  const dispatchRoot = input.dispatchRoot ?? dispatchStateRoot();
  const withheld = withheldNames(machine);
  const cleanedBase = stripSecretNamedVariables(baseEnv);

  if (account.provider === undefined) {
    const env = passEnvironment(
      cleanedBase,
      { vendor: account.vendor as HarnessName, configDir: account.configDir },
      withheld,
    );
    if (account.vendor === claudeCode.name) {
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    }
    return ok({
      env,
      argv: [...input.argv],
      secrets: [],
      forwarder: null,
      stop: async () => {
        /* subscription accounts have no forwarder to stop */
      },
    });
  }

  const untrustedDirs = [
    ...new Set(
      [input.repoRoot, input.cwd].filter(
        (dir): dir is string => dir !== undefined && dir !== "",
      ),
    ),
  ];
  const secretOutcome = await resolveWorkerCredential(
    account,
    account.provider,
    machine,
    baseEnv,
    untrustedDirs,
    dispatchRoot,
  );
  if (!secretOutcome.ok) return secretOutcome;
  const secret = secretOutcome.value;
  const secrets = [secret];

  const gate = await usageGate(account, secret, {
    wallBackoffMs: machine.wallBackoffMs,
    root: dispatchRoot,
  });
  if (!gate.ok) {
    return failed(
      gate.failure.code === "rate-limited" ? "wall-active" : "provider-held",
      `${account.name} refused by provider usage gate (${gate.failure.code}): ${gate.failure.reason}`,
    );
  }

  const profileErr = materializeAccountProfile(account, baseEnv);
  if (profileErr !== null) return failed("provider-held", profileErr);

  const launch = providerLaunchOf(account);
  if (launch === undefined)
    return failed("provider-held", `${account.name} has no provider route`);

  const startedForwarder = startLaunchForwarder(
    { configDir: account.configDir, provider: launch },
    input.onForwarderRefusal ??
      ((reason) => console.error(`jig worker: ${reason}`)),
  );
  if (!startedForwarder.ok)
    return failed(
      "provider-held",
      `${account.name} redirect guard could not start: ${startedForwarder.failure.reason}`,
    );
  const forwarder = startedForwarder.value;
  if (forwarder !== null) {
    rememberSecret(forwarder.token);
    secrets.push(forwarder.token);
  }

  return finalizeProviderLaunch({
    input,
    launch,
    secret,
    secrets,
    cleanedBase,
    baseEnv,
    withheld,
    forwarder,
  });
}
