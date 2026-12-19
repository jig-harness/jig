/**
 * The environment a pass billed to an account runs in, and the identity it
 * resolves to, built before the launch starts (`accounts.ts` admits it).
 *
 * The environment (`passEnvironment`) is the wrapper's base with every
 * registered harness's credential variables (the ones the drive's resolver
 * reads before a configuration directory), directory variable and session
 * markers removed, whatever their letter case, and the account's own
 * configuration directory set, so the drive's resolver and quota adapters
 * read that account and no other, the harness reaches its vendor's own
 * endpoint, and the session detects its own agent rather than the
 * wrapper's. A provider account's environment adds its route
 * (`provider-environment.ts`) beside it (`providerPassEnvironment`), and
 * `providerLaunchOf` carries what that route adds.
 *
 * Before a launch the tick resolves, with the drive's own resolver, the
 * identity the wrapper's environment yields for the admitted account
 * (`passEnvironment`), and compares it with the account's `identity`
 * (`checkIdentity`); a mismatch, or an identity that does not resolve,
 * starts nothing. A provider account's environment declares its derived
 * identity, which the resolver reads before any credential, so its check
 * needs no secret.
 */
import { resolve } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { run } from "../../shared/proc.ts";
import {
  credentialVariables,
  directoryVariables,
  withAccountDirectory,
  type HarnessName,
  harnessOrDefault,
  isSessionMarker,
} from "../../shared/agent-harness/index.ts";
import {
  type ProviderLaunch,
  withoutRouting,
  withoutVariables,
  withProviderVariables,
} from "../../shared/machine-file/provider-environment.ts";
import { isPassVendor } from "../../skills/drive-pr/scripts/lib/pass-command.ts";
import {
  processEnvironment,
  type ProcessSettings,
} from "./runtime/process-environment.ts";
import type { MachineAccount } from "./machine-config.ts";
import { providerAllowedHosts } from "../../shared/machine-file/provider-account.ts";

export type Env = Record<string, string | undefined>;

/**
 * The environment a pass billed to `account` runs in: `base` with every
 * registered harness's credential variables (the ones the drive's resolver
 * reads before a configuration directory), directory variable and session
 * markers (`CLAUDECODE`, `CODEX_…`), the routing namespace
 * (`provider-environment.ts`: every vendor-prefixed endpoint, token and
 * switch, and Jig's own provider-launch variables) and `withheld`, the
 * credential command's variables of the configuration the caller read
 * (`credential_env`), removed whatever their letter case, and the account's
 * configuration directory set, so the drive's resolver and quota adapters
 * read that account and no other, the harness reaches its vendor's own
 * endpoint, and the session detects its own agent rather than the
 * wrapper's.
 */
export function passEnvironment(
  base: Env,
  account: { vendor: HarnessName; configDir: string },
  withheld: readonly string[],
  phase: "bootstrap" | "stage" = "stage",
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base))
    if (value !== undefined) env[key] = value;
  // Whatever the letter case: a mixed-case spelling reaches the pass as surely as the exact one.
  withoutVariables(
    env,
    [
      ...credentialVariables(),
      ...directoryVariables(),
      "CLAUDECODE",
      ...withheld,
    ],
    ["CODEX_"],
  );
  withoutRouting(env);
  for (const name of Object.keys(env))
    if (isSessionMarker(name)) delete env[name];
  const scoped = withAccountDirectory(
    env,
    harnessOrDefault(account.vendor),
    account.configDir,
    base,
    phase,
  );
  // The harness may restore host anchors (`GH_CONFIG_DIR`…) from `base`; a name the credential command supplies never reaches the pass.
  withoutVariables(scoped, [...withheld], []);
  return scoped;
}

/**
 * The environment a pass billed to a provider account runs in: the one a
 * subscription account's pass starts from (`passEnvironment`), with every
 * other provider key removed and the account's own route added
 * (`withProviderVariables`): its credential, where one is given, its base
 * URL and its identity.
 */
export function providerPassEnvironment(
  base: Env,
  account: { vendor: HarnessName; configDir: string },
  launch: ProviderLaunch,
  credential: string | null,
  withheld: readonly string[],
  headless = true,
  endpointOverride?: string,
): Record<string, string> {
  return withProviderVariables(
    passEnvironment(base, account, withheld),
    launch,
    credential,
    headless,
    endpointOverride,
  );
}

/** What a provider account's launch adds to its environment; `undefined` for a subscription account. */
export function providerLaunchOf(
  account: Pick<MachineAccount, "identity" | "provider">,
): ProviderLaunch | undefined {
  const p = account.provider;
  if (p === undefined) return undefined;
  const hosts = providerAllowedHosts(p);
  return {
    harness: p.harness,
    provider: p.provider,
    baseUrl: p.baseUrl,
    identity: account.identity,
    ...(p.protocol === undefined ? {} : { protocol: p.protocol }),
    ...(hosts.length === 0 ? {} : { allowedHosts: hosts }),
    ...(p.model === undefined ? {} : { model: p.model }),
    ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}),
  };
}

const RUN_TS = resolve(import.meta.dir, "../run.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");

export type IdentityCheck = { ok: true } | { ok: false; reason: string };

/**
 * Resolve, with the drive's own resolver, the identity a pass billed to
 * `account` would run under, and compare it with the account's `identity`.
 * The resolver runs in a child given the bootstrap environment with the
 * account's identity and configuration directory. `withheld` names the
 * credential command's variables (`credential_env`) of the tick's configuration.
 */
export async function checkIdentity(
  account: MachineAccount,
  timeoutSec: number,
  settings: ProcessSettings | undefined,
  withheld: readonly string[],
): Promise<IdentityCheck> {
  const vendor = account.vendor;
  if (!isPassVendor(vendor))
    return {
      ok: false,
      reason: `the drive documents no pass command for the vendor ${vendor}`,
    };
  const selected = { vendor, configDir: account.configDir };
  const provider = providerLaunchOf(account);
  const environment =
    settings === undefined
      ? passEnvironment(process.env, selected, withheld, "bootstrap")
      : processEnvironment(
          process.env,
          settings,
          selected,
          undefined,
          provider,
        );
  const done = await run(
    [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      RUN_TS,
      "identity",
      vendor,
    ],
    {
      timeoutSec,
      env:
        provider === undefined
          ? environment
          : withProviderVariables(environment, provider, null),
    },
  );
  if (done.code !== 0)
    return {
      ok: false,
      reason: `the identity resolver failed (exit ${done.code}): ${done.stderr.trim().slice(0, 200)}`,
    };
  let found: unknown;
  try {
    found = JSON.parse(done.stdout);
  } catch {
    found = null;
  }
  if (!isMapping(found))
    return { ok: false, reason: "the identity resolver printed no answer" };
  if (typeof found.account !== "string")
    return {
      ok: false,
      reason: `${account.configDir} resolves to no identity (${String(found.reason ?? "no reason given")})`,
    };
  return found.account.toLowerCase() === account.identity.toLowerCase()
    ? { ok: true }
    : {
        ok: false,
        reason: `${account.configDir} resolves to ${found.account}, not ${account.identity}`,
      };
}
