/**
 * OpenCode behind the agent-harness interface (`port.ts`): the first
 * harness that is not a vendor's own program, an opt-in trial
 * (ADR-0026, design/provider-accounts.md).
 *
 * A headless pass is `opencode run --pure --dir <dir> --format json`: no
 * external plugins, the directory it works in named (the one it starts in
 * unless the request names another; a launch removes `PWD`, which OpenCode
 * would otherwise read as its directory and so refuse the worktree's files
 * as outside it), its events printed one JSON object per line, then the
 * model (`-m <provider>/<model>`, OpenCode's own naming) and effort
 * (`--variant`), `--auto` only on a host that opted in to unattended runs,
 * then the prompt. It runs a skill the prompt names. It prints its session
 * id in every event (`opencode-events.ts`), so a pass names none, and a
 * person resumes one with `--session <id>`.
 *
 * OpenCode keeps its state in the XDG base directories, so a launch puts
 * each beneath the account's directory (`config`, `data`, `state`,
 * `cache`): the account's login, settings, sessions and its warm dependency
 * cache stay its own across passes, and the host's (`~/.local/share/opencode`
 * and the rest) are never read. The pass's other programs read their XDG
 * directories there too, so a launch points `gh`, `git` and `mise` back at
 * the host's own. OpenCode reads no single directory variable; a launch
 * names the account's directory in `JIG_OPENCODE_HOME`.
 *
 * OpenCode reaches many providers, with logins of its own, so it runs only
 * under a provider account, never a subscription's, and its launch pins
 * the account's provider (`providerPin`): `OPENCODE_CONFIG_CONTENT`, which
 * outranks every configuration file a repository or the host holds, enables
 * that provider alone and sends it to the account's base URL, so no login a
 * repository's `opencode.json` or a plugin adds (Claude's or Google's
 * consumer sign-in among them, which ADR-0026 bars from any third-party
 * harness) and no endpoint it names is used. Every `OPENCODE_…` variable
 * but its credentials is its own session's marker or the host's override of
 * its configuration, and no launch inherits one.
 *
 * Its sessions live in one SQLite database under the data directory, as
 * rows no file is named after: a launch's end removes only the entries that
 * carry its session ids (snapshots, stored diffs), and the database, with
 * every session's content, goes at the idle sweep of the account. No
 * transcript file per session exists, so `transcript` finds none and a
 * pass's cost is read from what it printed, where a caller holds it.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { swallow } from "../errors.ts";
import { resolved, tokenFingerprint, unresolved } from "./account-identity.ts";
import {
  openCodeSessionIn,
  openCodeStop,
  openCodeUsage,
} from "./opencode-events.ts";
import { namedSkillPrompt, routeWords } from "./route-words.ts";
import type {
  AccountIdentity,
  AgentHarness,
  HarnessCapabilities,
  HarnessEnvironment,
  HostEnvironment,
  InteractiveRequest,
  PassRequest,
} from "./port.ts";

const NAME = "opencode";

/** The variable a launch names the account's directory in. */
export const OPENCODE_HOME = "JIG_OPENCODE_HOME";

/** The variable OpenCode reads inline configuration from, above every file. */
export const OPENCODE_CONFIG_CONTENT = "OPENCODE_CONFIG_CONTENT";

/** The words that let a headless pass run without asking for each permission. */
export const OPENCODE_AUTO = "--auto";

/** The credential variables OpenCode reads for its providers, which no launch inherits. */
const CREDENTIALS = ["OPENCODE_API_KEY", "MELIOUS_API_KEY"] as const;

/** The XDG base directories and where each lives beneath the account's directory, and beneath a home when the host names none. */
const XDG = [
  { variable: "XDG_CONFIG_HOME", sub: "config", home: ".config" },
  { variable: "XDG_DATA_HOME", sub: "data", home: join(".local", "share") },
  { variable: "XDG_STATE_HOME", sub: "state", home: join(".local", "state") },
  { variable: "XDG_CACHE_HOME", sub: "cache", home: ".cache" },
] as const;

type XdgVariable = (typeof XDG)[number]["variable"];

/** The host's XDG directory `variable`: what it names when that is an absolute path, else its default beneath the host's home. */
function hostXdg(host: HostEnvironment, variable: XdgVariable): string {
  const named = host[variable];
  if (named !== undefined && isAbsolute(named)) return named;
  const home =
    host.HOME !== undefined && host.HOME !== "" ? host.HOME : homedir();
  const entry = XDG.find((x) => x.variable === variable);
  return join(home, entry?.home ?? "");
}

/** `host[variable]` when it is set, else `fallback`. */
function hostOr(
  host: HostEnvironment,
  variable: string,
  fallback: string,
): string {
  const value = host[variable];
  return value !== undefined && value !== "" ? value : fallback;
}

/**
 * Where the pass's other programs find the host's own state while the XDG
 * directories name the account's: `gh`'s login, `mise`'s runtimes and
 * settings, and `git`'s global configuration where the host keeps it only
 * in its XDG file (a `~/.gitconfig` is read whatever XDG names).
 */
function hostAnchors(host: HostEnvironment): Record<string, string> {
  const config = hostXdg(host, "XDG_CONFIG_HOME");
  const anchors: Record<string, string> = {
    GH_CONFIG_DIR: hostOr(host, "GH_CONFIG_DIR", join(config, "gh")),
    MISE_CONFIG_DIR: hostOr(host, "MISE_CONFIG_DIR", join(config, "mise")),
    MISE_DATA_DIR: hostOr(
      host,
      "MISE_DATA_DIR",
      join(hostXdg(host, "XDG_DATA_HOME"), "mise"),
    ),
    MISE_STATE_DIR: hostOr(
      host,
      "MISE_STATE_DIR",
      join(hostXdg(host, "XDG_STATE_HOME"), "mise"),
    ),
    MISE_CACHE_DIR: hostOr(
      host,
      "MISE_CACHE_DIR",
      join(hostXdg(host, "XDG_CACHE_HOME"), "mise"),
    ),
  };
  const globalGit = host.GIT_CONFIG_GLOBAL;
  if (globalGit !== undefined && globalGit !== "")
    anchors.GIT_CONFIG_GLOBAL = globalGit;
  else {
    const home =
      host.HOME !== undefined && host.HOME !== "" ? host.HOME : homedir();
    const xdgGit = join(config, "git", "config");
    if (!existsSync(join(home, ".gitconfig")) && existsSync(xdgGit))
      anchors.GIT_CONFIG_GLOBAL = xdgGit;
  }
  return anchors;
}

/**
 * The variables a launch on `configDir` sets: its name, the XDG directories
 * beneath it, the host's anchors, and the switch that keeps the host's
 * Claude Code instructions (`~/.claude/CLAUDE.md`) out of the pass's prompt,
 * and so away from the provider. Skills it finds stay listed.
 */
function accountVariables(
  configDir: string,
  host: HostEnvironment,
): Record<string, string> {
  const vars: Record<string, string> = { [OPENCODE_HOME]: configDir };
  for (const { variable, sub } of XDG) vars[variable] = join(configDir, sub);
  return {
    ...vars,
    ...hostAnchors(host),
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
  };
}

/**
 * The inline configuration that holds a launch to `provider`: it alone
 * enabled, sent to `baseUrl`, and no session shared or program updated.
 */
function providerPin(
  provider: string,
  baseUrl: string | null,
): Record<string, string> {
  const config = {
    enabled_providers: [provider],
    provider: {
      [provider]: { options: baseUrl === null ? {} : { baseURL: baseUrl } },
    },
    share: "disabled",
    autoupdate: false,
  };
  return { [OPENCODE_CONFIG_CONTENT]: JSON.stringify(config) };
}

/** Whether `variable` is OpenCode's own (`OPENCODE`, `OPENCODE_…`) and not a credential: a session's marker, or the host's override of its configuration. */
function isSessionMarker(variable: string): boolean {
  const upper = variable.toUpperCase();
  return (
    /^OPENCODE(?:_|$)/.test(upper) &&
    !CREDENTIALS.some((name) => name === upper)
  );
}

/** The data directory a login is read from: the named XDG one, else the account's, else the home's. */
function dataHome(env: HostEnvironment): string {
  const xdg = env.XDG_DATA_HOME;
  if (xdg !== undefined && isAbsolute(xdg)) return xdg;
  const account = env[OPENCODE_HOME];
  if (account !== undefined && account !== "") return join(account, "data");
  return hostXdg(env, "XDG_DATA_HOME");
}

const PROVENANCE = "XDG_DATA_HOME opencode auth.json";

/** A login's kind and the secret its fingerprint is taken from: an OAuth login's refresh token, else its key; `null` for no login. */
function loginSecret(login: unknown): { kind: string; secret: string } | null {
  if (typeof login !== "object" || login === null) return null;
  const entry = login as Record<string, unknown>;
  const oauth = entry.type === "oauth";
  const secret = oauth ? entry.refresh : (entry.key ?? entry.token);
  return typeof secret === "string" && secret !== ""
    ? { kind: oauth ? "oauth" : "api-key", secret }
    : null;
}

/** The first login `auth.json` holds, by provider name: a key's fingerprint, or an OAuth login's refresh token's. */
function authIdentity(path: string, parsed: unknown): AccountIdentity {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return unresolved(NAME, PROVENANCE, `${path} is not a mapping`);
  const logins = parsed as Record<string, unknown>;
  for (const provider of Object.keys(logins).sort((left, right) =>
    left.localeCompare(right),
  )) {
    const login = loginSecret(logins[provider]);
    if (login !== null)
      return resolved(
        NAME,
        `${provider}:${login.kind}:${tokenFingerprint(login.secret)}`,
        PROVENANCE,
      );
  }
  return unresolved(NAME, PROVENANCE, `${path} holds no login`);
}

/**
 * The account a pass bills: a provider key in the environment wins, by its
 * fingerprint; else the first login in the account's `auth.json`.
 */
function accountIdentity(env: HostEnvironment): AccountIdentity {
  for (const name of CREDENTIALS) {
    const key = env[name] ?? "";
    if (key !== "")
      return resolved(NAME, `api-key:${tokenFingerprint(key)}`, name);
  }
  const path = join(dataHome(env), "opencode", "auth.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    swallow(error, "the account's OpenCode login could not be read");
    return unresolved(NAME, PROVENANCE, `${path} could not be read`);
  }
  try {
    return authIdentity(path, JSON.parse(text));
  } catch (error) {
    swallow(error, "the account's OpenCode login does not read as JSON");
    return unresolved(NAME, PROVENANCE, `${path} did not parse as JSON`);
  }
}

function model(value: string): string[] {
  return ["-m", value];
}

function effort(value: string): string[] {
  return ["--variant", value];
}

const DATA = join("data", "opencode");

const environment: HarnessEnvironment = {
  directoryVariable: OPENCODE_HOME,
  accountVariables,
  launchUnset: ["PWD"],
  providerPin,
  credentialVariables: CREDENTIALS,
  isSessionMarker,
  sessionMarkers: () => ({ OPENCODE: "1" }),
  sessionStores: [
    join(DATA, "opencode.db"),
    join(DATA, "opencode.db-shm"),
    join(DATA, "opencode.db-wal"),
    join(DATA, "storage"),
    join(DATA, "snapshot"),
    join(DATA, "log"),
    join(DATA, "tool-output"),
  ],
};

const capabilities: HarnessCapabilities = {
  sessionId: "printed",
  turnCap: false,
  bypassOptIn: true,
  hostArgsAt: "never",
  subscriptionLogin: false,
  signInProbe: false,
  backgroundTasks: false,
  subagents: true,
  hooks: false,
  slashCommands: false,
  permissionModes: false,
  structuredQuestion: false,
  usage: true,
  classifyStop: true,
};

/** Where a pass's words go: after `run`, else after the program. */
function routeAt(argv: readonly string[]): number {
  return argv[1] === "run" ? 2 : 1;
}

export const opencode: AgentHarness = {
  name: NAME,
  label: "OpenCode",
  program: "opencode",
  runtime: "opencode",
  identify: () => ({
    name: NAME,
    label: "OpenCode",
    program: "opencode",
    runtime: "opencode",
    versions: null,
  }),
  passCommand: (request: PassRequest) => [
    "opencode",
    "run",
    "--pure",
    "--dir",
    request.cwd ?? ".",
    "--format",
    "json",
    ...routeWords(request, model, effort),
    ...(request.bypass === true ? [OPENCODE_AUTO] : []),
    ...(request.hostArgs ?? []),
    request.prompt,
  ],
  interactiveCommand: (request: InteractiveRequest) => [
    "opencode",
    ...(request.model == null ? [] : model(request.model)),
    "--pure",
    "--prompt",
    request.prompt,
  ],
  resumeCommand: (session) => ["opencode", "--pure", "--session", session],
  skillPrompt: namedSkillPrompt,
  model,
  effort,
  modelFlags: ["--model", "-m"],
  withModel: (argv, value) => {
    const at = routeAt(argv);
    return [...argv.slice(0, at), ...model(value), ...argv.slice(at)];
  },
  environment,
  accountIdentity,
  wallReader: null,
  sessionIdIn: openCodeSessionIn,
  transcript: () => null,
  usage: openCodeUsage,
  classifyStop: openCodeStop,
  capabilities,
};
