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

export function agentEnv(
  from: Environment,
  tool: ToolId,
): Record<string, string> {
  const names = [
    ...KEPT,
    ...TOOLS[tool].account,
    ...Object.keys(from).filter((name) => /^LC_[A-Z]+$/.test(name)),
  ];
  const kept = names.flatMap((name) => {
    const value = from[name];
    return value === undefined ? [] : [[name, value] as const];
  });
  return { ...Object.fromEntries(kept), ...FIXED };
}

/** Variables that load code into, or change, the programs a person's own run starts. */
const LOADING = /^(?:BUN_.*|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*)$/;
/** Variables that point gh or the skills at a repository or an API other than the proven ones. */
const REDIRECTING = /^(?:GH_(?:REPO|HOST)|JIG_GITHUB_(?:API|GRAPHQL)_URL)$/;

/** The person's own environment without the variables that load code or lead to another forge. */
export const personEnv = (from: Environment): Record<string, string> =>
  Object.fromEntries(
    Object.entries(from).flatMap(([name, value]) =>
      value === undefined || LOADING.test(name) || REDIRECTING.test(name)
        ? []
        : [[name, value]],
    ),
  );
