// Scope: the environment a managed agent gets: the names listed here and
// nothing else. No forge or tracker credential, no SSH agent and no variable
// that loads code into a program is on the list, so a variable nobody thought
// of stays out. Git and gh are pointed away from the person's configuration
// and from every transport but local files. An agent that can run commands can
// unset any of those variables, so this module is not the boundary by itself:
// the dispatcher runs the harness where the home holds no credentials and
// nothing reaches a forge, and the agent tool's sandbox keeps its commands off
// the network. Other credentials kept in files are out of this module's reach.
import { devNull } from "node:os";
import {
  ANTIGRAVITY_PROFILE_ENV,
  antigravityEnvOverrides,
} from "./antigravity.ts";
import { TOOLS, type ToolId } from "./tools.ts";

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

/** Variables that change the runtime: the code or options it reads, or what it prints. */
const ALTERING = /^(?:BUN_.*|NODE_OPTIONS)$/;
/** Where Bun and its global packages are kept: a shell's settings, which change nothing here. */
const SHELL_SETTING = /^BUN_INSTALL(?:_.*)?$/;

/** Whether a variable named `name` changes the program that runs, so the harness refuses to start with it. */
export const altersRuntime = (name: string): boolean =>
  ALTERING.test(name) && !SHELL_SETTING.test(name);
