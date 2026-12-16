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
  /** The most tasks (processes and threads) one session's service may hold (`process.tasks_max`); `DEFAULT_SESSION_TASKS_MAX` when absent. */
  tasksMax?: number | "infinity";
  /** The most memory one session's service may use (`process.memory_max`); unlimited when absent. */
  memoryMax?: string;
}

/**
 * A session that starts processes without end is stopped inside its own
 * service before it takes the host's memory from every other one. A full test
 * run holds a few thousand tasks at most.
 */
const DEFAULT_SESSION_TASKS_MAX = 8192;

/** The `systemd-run` properties that bound one session's service. */
export function sessionLimitProperties(settings: ProcessSettings): string[] {
  return [
    `--property=TasksMax=${settings.tasksMax ?? DEFAULT_SESSION_TASKS_MAX}`,
    ...(settings.memoryMax === undefined
      ? []
      : [`--property=MemoryMax=${settings.memoryMax}`]),
  ];
}

const PROCESS_KEYS = ["path", "env_keep", "tasks_max", "memory_max"];

/** A size as systemd reads one: bytes, a binary suffix or a share of the host's memory. */
const MEMORY_SIZE = /^[1-9]\d*[KMGT%]?$/;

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

function isTasksMax(value: unknown): value is number | "infinity" {
  return (
    value === "infinity" ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  );
}

const MEMORY_UNITS: Record<string, bigint> = {
  "": 1n,
  K: 1024n,
  M: 1024n ** 2n,
  G: 1024n ** 3n,
  T: 1024n ** 4n,
};

/** A size systemd accepts: a share of 1% to 100%, or a byte count within 64 bits. */
function isMemoryMax(value: unknown): value is string {
  if (typeof value !== "string" || !MEMORY_SIZE.test(value)) return false;
  const amount = BigInt(value.replace(/[KMGT%]$/, ""));
  if (value.endsWith("%")) return amount >= 1n && amount <= 100n;
  return amount * (MEMORY_UNITS[value.slice(-1)] ?? 1n) < 2n ** 64n;
}

/** A search path of absolute directories on one line. */
function isSearchPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !/[\r\n\0]/.test(value) &&
    value.split(delimiter).every(isAbsolute)
  );
}

/** The machine file's `process.tasks_max` and `process.memory_max`. */
function sessionLimits(
  value: Record<string, unknown>,
): Outcome<Pick<ProcessSettings, "tasksMax" | "memoryMax">, "invalid"> {
  const { tasks_max: tasks, memory_max: memory } = value;
  if (tasks !== undefined && !isTasksMax(tasks))
    return failed(
      "invalid",
      'process.tasks_max must be a positive integer or "infinity"',
    );
  if (memory !== undefined && !isMemoryMax(memory))
    return failed(
      "invalid",
      "process.memory_max must be a size such as 32G, or a share such as 50%",
    );
  return ok({
    ...(tasks === undefined ? {} : { tasksMax: tasks }),
    ...(memory === undefined ? {} : { memoryMax: memory }),
  });
}

export function processSettings(
  value: unknown,
): Outcome<ProcessSettings, "invalid"> {
  const invalid = (reason: string) => failed("invalid", reason);
  if (value === undefined) return ok({ envKeep: [] });
  if (!isMapping(value)) return invalid("process must be a mapping");
  const unknown = Object.keys(value).find((key) => !PROCESS_KEYS.includes(key));
  if (unknown !== undefined) return invalid(`process.${unknown} is unknown`);
  const path = value.path;
  if (path !== undefined && !isSearchPath(path))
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
  const limits = sessionLimits(value);
  if (!limits.ok) return limits;
  return ok({
    ...(path === undefined ? {} : { path }),
    envKeep: [...new Set(keep as string[])],
    ...limits.value,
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
