/**
 * Bootstrap environment shared by the process runtime's probes and wrapper.
 * The wrapper gives the stage its account-scoped XDG paths after claiming
 * the account directory.
 * A subscription account's keeps the base set and the configured names,
 * never a blocked one and nothing of the routing namespace
 * (`provider-environment.ts`), so a name `process.env_keep` keeps, such as
 * `ANTHROPIC_BASE_URL`, never routes a pass. A provider account's starts
 * from the same and has every provider key removed besides, so a name
 * `process.env_keep` keeps for a subscription account's pass, such as
 * `GEMINI_API_KEY`, never reaches it; its route's identity and base URL are
 * added, and the wrapper adds its credential once it has resolved it.
 * Neither carries a credential command's variable (`credentialEnv`), even
 * one a harness restores as a host anchor.
 */
import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
  credentialVariables,
  directoryVariables,
  withAccountDirectory,
  type HarnessName,
  harnessOrDefault,
  isSessionMarker,
} from "../../../shared/agent-harness/index.ts";
import { isMapping } from "../../../shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { HOOK_WORKTREE_ENV } from "../../../shared/worktree-hooks.ts";
import {
  type ProviderLaunch,
  withoutRouting,
  withoutVariables,
  withProviderVariables,
} from "../provider-environment.ts";

export interface ProcessSettings {
  path?: string;
  envKeep: string[];
  /** The credential command's variables (`credential_env`), which only a provider account's wrapper gets, to resolve its credential with. */
  credentialEnv?: string[];
}

type Environment = Record<string, string | undefined>;

const BASE = [
  "HOME",
  "USER",
  "LANG",
  "TMPDIR",
  "JIG_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
];
/** Directory variables: a relative value would name another place once the launch changes to its workspace. */
const PLACES = new Set(["TMPDIR", "LOCK_ROOT"]);
const BLOCKED = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CLAUDECODE",
  "JIG_LAUNCH",
  // A pass carrying it would be read as a worktree hook's leftover.
  HOOK_WORKTREE_ENV,
  "PATH",
  "BASH_ENV",
  "ENV",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
]);

/** Whether the process runtime never passes `name` on: a credential, a directory, a session marker, or what changes the program that runs. */
export function isBlockedVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    BLOCKED.has(upper) ||
    directoryVariables().some((v) => v.toUpperCase() === upper) ||
    credentialVariables().some((v) => v.toUpperCase() === upper) ||
    isSessionMarker(name) ||
    isSessionMarker(upper) ||
    /^(CODEX_|LD_|DYLD_)/.test(upper)
  );
}

export function processSettings(
  value: unknown,
): Outcome<ProcessSettings, "invalid"> {
  const invalid = (reason: string) => failed("invalid", reason);
  if (value === undefined) return ok({ envKeep: [] });
  if (!isMapping(value)) return invalid("process must be a mapping");
  const unknown = Object.keys(value).find(
    (key) => key !== "path" && key !== "env_keep",
  );
  if (unknown !== undefined) return invalid(`process.${unknown} is unknown`);
  const path = value.path;
  if (
    path !== undefined &&
    (typeof path !== "string" ||
      /[\r\n\0]/.test(path) ||
      !path.split(delimiter).every(isAbsolute))
  )
    return invalid("process.path must contain only absolute directories");
  const keep = value.env_keep === undefined ? [] : value.env_keep;
  if (!Array.isArray(keep))
    return invalid("process.env_keep must list environment variable names");
  for (const name of keep) {
    if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name))
      return invalid("process.env_keep must list environment variable names");
    if (isBlockedVariable(name))
      return invalid(`process.env_keep cannot keep ${name}`);
  }
  return ok({
    ...(path === undefined ? {} : { path }),
    envKeep: [...new Set(keep as string[])],
  });
}

/** A relative PATH entry would resolve inside the branch's checkout. */
function inheritedPath(path: string | undefined, fallback: string): string {
  const absolute = path?.split(delimiter).filter(isAbsolute).join(delimiter);
  return absolute || fallback;
}

/** Windows gives the home and system paths their own names. */
function nativeEnvironment(
  source: Environment,
  configuredPath: string | undefined,
): Record<string, string> {
  if (process.platform !== "win32")
    return {
      PATH: configuredPath ?? inheritedPath(source.PATH, "/usr/bin:/bin"),
    };
  const entries = new Map(
    Object.entries(source).map(([name, value]) => [name.toUpperCase(), value]),
  );
  const systemRoot = entries.get("SYSTEMROOT");
  const home = entries.get("HOME") ?? entries.get("USERPROFILE");
  return {
    ...(home === undefined ? {} : { HOME: home, USERPROFILE: home }),
    ...(systemRoot === undefined ? {} : { SystemRoot: systemRoot }),
    PATH:
      configuredPath ??
      inheritedPath(
        entries.get("PATH"),
        join(systemRoot ?? "C:\\Windows", "System32"),
      ),
  };
}

export function processEnvironment(
  source: Environment,
  settings: ProcessSettings,
  account: { vendor: HarnessName; configDir: string },
  launch?: string,
  provider?: ProviderLaunch,
): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(source))
    if (
      value !== undefined &&
      !isBlockedVariable(name) &&
      (BASE.includes(name) ||
        name.startsWith("LC_") ||
        settings.envKeep.includes(name))
    )
      env[name] = PLACES.has(name) && value !== "" ? resolve(value) : value;
  Object.assign(env, nativeEnvironment(source, settings.path));
  withAccountDirectory(
    env,
    harnessOrDefault(account.vendor),
    account.configDir,
    source,
    "bootstrap",
  );
  // The harness may restore host anchors (`GH_CONFIG_DIR`…) from `source`; a name the credential command supplies never reaches the pass.
  withoutVariables(env, settings.credentialEnv ?? []);
  if (launch !== undefined) env.JIG_LAUNCH = launch;
  withoutRouting(env);
  return provider === undefined
    ? env
    : withProviderVariables(env, provider, null);
}
