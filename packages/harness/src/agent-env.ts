// Scope: the environment a managed agent gets: the names listed here and
// nothing else. No forge or tracker credential, no SSH agent and no variable
// that loads code into a program is on the list, so a variable nobody thought
// of stays out. Git and gh are pointed away from the person's configuration
// and from every transport but local files. An agent that can run commands can
// unset any of those variables, so this module is not the boundary by itself:
// isolation.ts is, for a tool that runs isolated. Such a tool gets a home and
// a search path of the isolation's own, and no path of the person's.
import { devNull } from "node:os";
import {
  ANTIGRAVITY_PROFILE_ENV,
  antigravityEnvOverrides,
} from "./antigravity.ts";
import { AGENT_HOME } from "./isolation-command.ts";
import { isolatedTool, TOOLS, type ToolId } from "./tools.ts";

export { AGENT_HOME };

const KEPT = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "APPDATA",
  "COMSPEC",
  "LOCALAPPDATA",
  "PATHEXT",
  "SYSTEMROOT",
  "USERPROFILE",
];

/** Set on everything a managed worker starts; with it the harness refuses to run or install anything. */
export const MANAGED_MARK = "JIG_MANAGED_WORKER";

/** What keeps git and gh from finding the person's own credentials or asking for one, and git from the person's remotes. */
const FIXED: Readonly<Record<string, string>> = {
  [MANAGED_MARK]: "1",
  GH_CONFIG_DIR: `${devNull}/jig`,
  GIT_ALLOW_PROTOCOL: "file",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

export type Environment = Readonly<Record<string, string | undefined>>;

const PROFILE_OWNED = new Set([
  "HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  ANTIGRAVITY_PROFILE_ENV,
]);

export function agentEnv(
  from: Environment,
  tool: ToolId,
): Record<string, string> {
  const names = [
    ...KEPT,
    ...TOOLS[tool].account,
    ...Object.keys(from).filter((name) => /^LC_[A-Z]+$/.test(name)),
  ].filter((name) => tool !== "antigravity" || !PROFILE_OWNED.has(name));
  const kept = names.flatMap((name) => {
    const value = from[name];
    return value === undefined ? [] : [[name, value] as const];
  });
  return {
    ...Object.fromEntries(kept),
    ...(tool === "antigravity" ? antigravityEnvOverrides(from) : {}),
    ...FIXED,
  };
}

/** An isolated agent's home: new, empty and gone with the isolation. */
/** The system's program directories, after the repository's pinned tools. */
const ISOLATED_PATH = ["/usr/local/bin", "/usr/bin", "/bin"] as const;
/** The search path of an isolated agent: pinned tools first, then the system's. */
export const isolatedPath = (pinned: readonly string[] = []): string =>
  [...new Set([...pinned, ...ISOLATED_PATH])].join(":");
/** What an isolated agent keeps of the caller's: words about the person and the language, never a path or a proxy. */
const ISOLATED_KEPT = ["USER", "LOGNAME", "LANG", "LANGUAGE", "TZ", "TERM"];
/** What the isolation's own programs add: where it starts, the way to the model, and the attempt's mark. */
const ISOLATED_ADDED = ["PWD", "HTTPS_PROXY", "JIG_WORKER_ATTEMPT"];

const isKeptIsolated = (name: string, tool: ToolId): boolean =>
  ISOLATED_KEPT.includes(name) ||
  /^LC_[A-Z]+$/.test(name) ||
  TOOLS[tool].account.includes(name);

/** What every isolated agent of `tool` gets, with the values it must have. */
const isolatedFixed = (
  tool: ToolId,
  opencodeConfig?: string,
  path = isolatedPath(),
): Readonly<Record<string, string>> => ({
  ...isolatedTool(tool)?.settings,
  ...(opencodeConfig === undefined
    ? {}
    : { OPENCODE_CONFIG_CONTENT: opencodeConfig }),
  ...FIXED,
  HOME: AGENT_HOME,
  PATH: path,
  SHELL: "/bin/bash",
  TMPDIR: "/tmp",
});

/** The whole environment of an agent that runs isolated. */
export const isolatedEnv = (
  from: Environment,
  tool: ToolId,
  opencodeConfig?: string,
  path?: string,
): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(from).flatMap(([name, value]) =>
      value !== undefined && isKeptIsolated(name, tool) ? [[name, value]] : [],
    ),
  ),
  ...isolatedFixed(tool, opencodeConfig, path),
});

/** What is wrong with `env` as the environment of an isolated agent, or undefined. */
export function isolatedEnvProblem(
  env: Environment,
  tool: ToolId,
  opencodeConfig?: string,
  path?: string,
): string | undefined {
  const fixed = isolatedFixed(tool, opencodeConfig, path);
  const extra = Object.keys(env).find(
    (name) =>
      !isKeptIsolated(name, tool) &&
      !ISOLATED_ADDED.includes(name) &&
      !Object.hasOwn(fixed, name),
  );
  if (extra !== undefined) return `the variable ${extra} is set`;
  const other = Object.keys(fixed).find((name) => env[name] !== fixed[name]);
  return other && `the variable ${other} has another value`;
}

/** Variables that load code into, or change, the programs a person's own run starts. */
const LOADING = /^(?:BUN_.*|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*)$/;
/** Variables that point gh or the skills at a repository, an API or a working tree other than the proven ones. */
const REDIRECTING = [
  "GH_REPO",
  "GH_HOST",
  "GIT_CONFIG",
  "JIG_GITHUB_API_URL",
  "JIG_GITHUB_GRAPHQL_URL",
  "DRIVE_PR_WORKTREE",
  "DRIVE_PR_TARGET",
];

/** The first variable of `from` that would send gh or the skills somewhere else, or undefined. A shell's own startup file can set it again, so leaving it out would not do. */
export const redirectingName = (from: Environment): string | undefined =>
  REDIRECTING.find((name) => from[name]);

/** The person's own environment without the variables that load code. */
export const personEnv = (from: Environment): Record<string, string> =>
  Object.fromEntries(
    Object.entries(from).flatMap(([name, value]) =>
      value === undefined || LOADING.test(name) ? [] : [[name, value]],
    ),
  );

/** Variables that change the runtime: the code or options it reads, or what it prints. */
const ALTERING = /^(?:BUN_.*|NODE_OPTIONS)$/;
/** Where Bun and its global packages are kept: a shell's settings, which change nothing here. */
const SHELL_SETTING = /^BUN_INSTALL(?:_.*)?$/;

/** Whether a variable named `name` changes the program that runs, so the harness refuses to start with it. */
export const altersRuntime = (name: string): boolean =>
  ALTERING.test(name) && !SHELL_SETTING.test(name);
