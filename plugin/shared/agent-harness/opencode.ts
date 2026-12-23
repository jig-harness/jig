/**
 * OpenCode 2.x (`>= 2.4.4`) behind the agent-harness interface (`port.ts`):
 * the first harness that is not a vendor's own program, an opt-in trial
 * (ADR-0026, design/provider-accounts.md).
 *
 * A headless pass is `opencode run --standalone --archived --format json
 * --title <title>`: a private stdin-lease server honoring this launch's
 * environment and pin (never attaching to a shared background service),
 * archived out of interactive session lists, its events printed one JSON
 * object per line, then the model (`-m <provider>/<model>[#<variant>]`,
 * folding effort into OpenCode 2.x's `#variant` suffix), `--auto` only on a
 * host that opted in to unattended runs, then the prompt. Every caller sets
 * the subprocess working directory to the worktree and a launch removes
 * `PWD`, which OpenCode would otherwise read in place of `current_dir()`. It
 * runs a skill the prompt names, prints its session id in every event
 * (`opencode-events.ts`), and resumes interactively with `--standalone
 * --session <id>` (or starts interactive sessions via `opencode mini
 * --standalone`).
 *
 * OpenCode keeps its state in the XDG base directories, so a launch puts
 * each beneath the account's directory (`config`, `data`, `state`,
 * `cache`): the account's settings, sessions and its warm dependency cache
 * stay its own across passes, and the host's (`~/.local/share/opencode` and
 * the rest) are never read. The pass's other programs read their XDG
 * directories there too, so a launch points `gh`, `git` and `mise` back at
 * the host's own. OpenCode reads no single directory variable; a launch
 * names the account's directory in `JIG_OPENCODE_HOME`.
 *
 * OpenCode reaches many providers, with logins of its own, so it runs only
 * under a provider account, never a subscription's. In OpenCode 2.x,
 * `policies` evaluate earliest-loaded-wins (`global` before repository
 * `opencode.json` before `OPENCODE_CONFIG_CONTENT`), while regular settings
 * evaluate last-wins. A launch therefore materializes global `policies` in
 * `$XDG_CONFIG_HOME/opencode/opencode.json` (`providerPinFiles`: deny `*`
 * then allow `<provider>` for `provider.use`, deny `*` for `plugin.use`, and
 * for a headless pass deny `tool.use` of `websearch`, `webfetch` and
 * `question`, the tools that would ask for input no pass can give)
 * and carries native V2 settings in `OPENCODE_CONFIG_CONTENT` (`providerPin`:
 * `providers.<provider>.settings.baseURL`, `share: "disabled"`, `update:
 * "disable"`), so no hostile repository `opencode.json` or plugin can enable
 * another provider (including Claude or Google consumer sign-ins, which
 * ADR-0026 bars from any third-party harness) or redirect its endpoint.
 * Every `OPENCODE_…` variable but its credentials is its own session's
 * marker or the host's override of its configuration, and no launch inherits
 * one.
 *
 * Its sessions and saved logins live in one SQLite database under the data
 * directory (`opencode.db`), as rows no file is named after: a launch's end
 * removes the entries that carry its session ids (snapshots, stored diffs)
 * and deletes its sessions' rows with OpenCode's own command
 * (`sessionRemoval`), and the whole database goes at the idle sweep of the
 * account. Environment-variable credentials are canonical in
 * OpenCode 2.x; `auth.json` is kept only as a legacy pre-migration fallback.
 * No transcript file per session exists, so `transcript` finds none and a
 * pass's cost is read from what it printed, where a caller holds it.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isRecord } from "../guards.ts";
import { swallow } from "../errors.ts";
import { attempt, failed } from "../outcome.ts";
import { resolved, tokenFingerprint, unresolved } from "./account-identity.ts";
import {
  isOpenCodeSession,
  openCodePermissionRequestScanner,
  openCodeStop,
  openCodeUsage,
} from "./opencode-events.ts";
import { namedSkillPrompt } from "./route-words.ts";
import { openCodeTelemetryReader } from "./session-telemetry.ts";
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

/** The minimum OpenCode 2.x CLI version Jig targets. */
export const OPENCODE_MIN_VERSION = "2.4.4";

/** Why an `opencode --version` result cannot enforce this harness's policy pins, if any: an unreadable version, one below the minimum, or another major release. */
export function openCodeVersionProblem(output: string): string | null {
  // `opencode --version` prints `opencode v2.4.4`; the `v` is a word character, so it sits inside the token's word boundary.
  const found =
    /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\b/.exec(
      output,
    );
  if (found === null)
    return `could not read an OpenCode version (requires >= ${OPENCODE_MIN_VERSION})`;
  const [, actualMajor = "", actualMinor = "", actualPatch = "", prerelease] =
    found;
  const [minimumMajor = "", minimumMinor = "", minimumPatch = ""] =
    OPENCODE_MIN_VERSION.split(".");
  const actual = [
    Number(actualMajor),
    Number(actualMinor),
    Number(actualPatch),
  ];
  const minimum = [
    Number(minimumMajor),
    Number(minimumMinor),
    Number(minimumPatch),
  ];
  const [actualMajorNumber = 0, actualMinorNumber = 0, actualPatchNumber = 0] =
    actual;
  const [
    minimumMajorNumber = 0,
    minimumMinorNumber = 0,
    minimumPatchNumber = 0,
  ] = minimum;
  if (
    actualMajorNumber < minimumMajorNumber ||
    (actualMajorNumber === minimumMajorNumber &&
      actualMinorNumber < minimumMinorNumber) ||
    (actualMajorNumber === minimumMajorNumber &&
      actualMinorNumber === minimumMinorNumber &&
      (actualPatchNumber < minimumPatchNumber ||
        (actualPatchNumber === minimumPatchNumber && prerelease !== undefined)))
  )
    return `OpenCode ${actual.join(".")}${prerelease === undefined ? "" : `-${prerelease}`} is below the required ${OPENCODE_MIN_VERSION}`;
  // The policy pins and inline settings are OpenCode 2.x's; another major may read them differently or not at all.
  if (actualMajorNumber > minimumMajorNumber)
    return `OpenCode ${actual.join(".")} is not a ${minimumMajorNumber}.x release, whose policy and configuration this harness pins (requires >= ${OPENCODE_MIN_VERSION}, < ${minimumMajorNumber + 1}.0.0)`;
  return null;
}

/** The variable a launch names the account's directory in. */
export const OPENCODE_HOME = "JIG_OPENCODE_HOME";

/** The variable OpenCode reads inline configuration from, evaluated last-wins for settings. */
export const OPENCODE_CONFIG_CONTENT = "OPENCODE_CONFIG_CONTENT";

/** The words that let a headless pass run without asking for each permission. */
export const OPENCODE_AUTO = "--auto";

/** The credential variables OpenCode reads for its routed providers, which no launch inherits. */
const CREDENTIALS = [
  "OPENCODE_API_KEY",
  "MELIOUS_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

const DEFAULT_TITLE = "jig pass";
const MAX_TITLE = 80;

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
 * Git's default ignore and attributes files, which Git reads beneath
 * `$XDG_CONFIG_HOME/git` when `core.excludesFile` and `core.attributesFile`
 * name none: copied from the host's XDG configuration directory into the
 * account's, so the pass's Git honours them without the launch exposing the
 * rest of the host's XDG configuration or overriding a host that names its
 * own files.
 */
function hostFiles(host: HostEnvironment): Record<string, string> {
  const config = hostXdg(host, "XDG_CONFIG_HOME");
  return Object.fromEntries(
    ["ignore", "attributes"].map((name) => [
      join("config", "git", name),
      join(config, "git", name),
    ]),
  );
}

/**
 * The variables a launch on `configDir` sets.
 * Bootstrap processes get the account name and host anchors. The OpenCode
 * stage also gets the account-scoped XDG directories and prompt isolation.
 * In OpenCode 2.x that flag skips all `CLAUDE.md` files (including repository
 * `CLAUDE.md` files when no `AGENTS.md` sits beside them), which is kept so
 * the host's `~/.claude/CLAUDE.md` (still read via `global.home`) never leaks
 * to the provider; `AGENTS.md` and skills stay read.
 */
function accountVariables(
  configDir: string,
  host: HostEnvironment,
  phase: "bootstrap" | "stage" = "stage",
): Record<string, string> {
  const vars = { [OPENCODE_HOME]: configDir, ...hostAnchors(host) };
  if (phase === "bootstrap") return vars;
  return {
    ...vars,
    ...Object.fromEntries(
      XDG.map(({ variable, sub }) => [variable, join(configDir, sub)]),
    ),
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
  };
}

// V2 matches the last applicable permission rule. Start with a definite
// answer for unknown tools and grant the tools used in a coding pass.
const HEADLESS_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  ...[
    "read",
    "edit",
    "glob",
    "grep",
    "shell",
    "skill",
    "subagent",
    "external_directory",
  ].map((action) => ({ action, resource: "*", effect: "allow" })),
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
];
const BLOCKED_TOOLS = ["websearch", "webfetch", "question"];
const HEADLESS_PERMISSION_DENIALS = BLOCKED_TOOLS.map((action) => ({
  action,
  resource: "*",
  effect: "deny",
}));
const HEADLESS_TOOL_DENIALS = BLOCKED_TOOLS.map((action) => ({
  action: "tool.use",
  resource: `${action}:*`,
  effect: "deny",
}));

// OpenCode reads the legacy keys before native permissions. Carry the
// authored rules after the headless defaults so they retain precedence.
const LEGACY_ACTIONS = new Map([
  ["bash", "shell"],
  ["task", "subagent"],
  ["write", "edit"],
  ["patch", "edit"],
  ["apply_patch", "edit"],
  ["experimental_image_generate", "generate_image"],
  ["experimental_video_generate", "generate_video"],
]);

function legacyPermissions(config: Record<string, unknown>) {
  const tools = isRecord(config.tools) ? Object.entries(config.tools) : [];
  const permission = config.permission;
  const rules =
    typeof permission === "string"
      ? [["*", permission] as const]
      : isRecord(permission)
        ? Object.entries(permission)
        : [];
  return [
    ...tools
      .filter(([, enabled]) => typeof enabled === "boolean")
      .map(([tool, enabled]) => ({
        action: LEGACY_ACTIONS.get(tool) ?? tool,
        resource: "*",
        effect: enabled ? "allow" : "deny",
      })),
    ...rules.flatMap(([tool, rule]) => {
      const action = LEGACY_ACTIONS.get(tool) ?? tool;
      const resources = isRecord(rule) ? Object.entries(rule) : [["*", rule]];
      return resources.map(([resource, effect]) => ({
        action,
        resource,
        effect,
      }));
    }),
  ];
}

function headlessConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const permissions: unknown[] = Array.isArray(config.permissions)
    ? config.permissions
    : [];
  const policies: unknown[] = Array.isArray(config.policies)
    ? config.policies
    : [];
  return {
    ...config,
    permissions: [
      ...HEADLESS_PERMISSIONS,
      ...[...legacyPermissions(config), ...permissions].map((rule) =>
        isRecord(rule) && rule.effect === "ask"
          ? { ...rule, effect: "deny" }
          : rule,
      ),
      ...HEADLESS_PERMISSION_DENIALS,
    ],
    // Policies evaluate earliest-first, so these denials lead the inline
    // layer and outrank an inline allow. That layer loads last, so they cannot
    // outrank an earlier global or repository allow; the account's pin file
    // carries the same denials in the layer that does. They stay here for a
    // launch that writes no pin file, such as a manually armed drive.
    policies: [...HEADLESS_TOOL_DENIALS, ...policies],
    websearch: false,
  };
}

/** A driver child can inherit the inline settings of a manual or provider launch. */
function headlessVariables(host: HostEnvironment): Record<string, string> {
  const raw = host[OPENCODE_CONFIG_CONTENT] ?? "{}";
  const parsed = attempt(
    "invalid-config",
    "Read OpenCode inline configuration",
    (): unknown => Bun.JSONC.parse(raw),
  );
  // Keep the original value when OpenCode needs to report an invalid config.
  if (!parsed.ok) return {};
  const config = parsed.value;
  if (
    !isRecord(config) ||
    (config.permissions !== undefined && !Array.isArray(config.permissions)) ||
    (config.policies !== undefined && !Array.isArray(config.policies))
  )
    return {};
  return {
    [OPENCODE_CONFIG_CONTENT]: JSON.stringify(headlessConfig(config)),
  };
}

/**
 * Native OpenCode 2.x inline settings (`OPENCODE_CONFIG_CONTENT`, evaluated
 * last-wins so they outrank any repository `opencode.json`): the account's
 * endpoint, with session sharing and self-update turned off. Provider and
 * plugin access are enforced by `providerPinFiles` in the global layer.
 * Headless launches also decide tool requests without an input channel.
 */
function providerPin(
  provider: string,
  baseUrl: string | null,
  headless = false,
): Record<string, string> {
  const config = {
    providers: {
      [provider]: { settings: baseUrl === null ? {} : { baseURL: baseUrl } },
    },
    share: "disabled",
    update: "disable",
  };
  return {
    [OPENCODE_CONFIG_CONTENT]: JSON.stringify(
      headless ? headlessConfig(config) : config,
    ),
  };
}

/**
 * Global OpenCode 2.x policy file (`$XDG_CONFIG_HOME/opencode/opencode.json`),
 * loaded ahead of any repository `opencode.json` so earliest-loaded-wins
 * `policies` hold the pass to `provider` alone and deny every plugin. A
 * headless pass also denies the tools that would ask for input here rather
 * than inline: this is the one layer an earlier global, repository or inline
 * `tool.use` allow cannot outrank. An interactive attach keeps OpenCode's
 * own tool settings.
 */
function providerPinFiles(
  provider: string,
  headless = false,
): Record<string, string> {
  const doc = {
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: provider, effect: "allow" },
      { action: "plugin.use", resource: "*", effect: "deny" },
      ...(headless ? HEADLESS_TOOL_DENIALS : []),
    ],
  };
  return {
    [join("config", "opencode", "opencode.json")]:
      `${JSON.stringify(doc, null, 2)}\n`,
  };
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

/** The first login legacy `auth.json` holds, by provider name: a key's fingerprint, or an OAuth login's refresh token's. */
function authIdentity(path: string, parsed: unknown): AccountIdentity {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return unresolved(NAME, PROVENANCE, `${path} is not a mapping`);
  const logins = parsed as Record<string, unknown>;
  // Code-unit order, not the locale's collation, so every host picks the same login.
  for (const provider of Object.keys(logins).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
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
 * The account a pass bills: OpenCode 2.x stores saved logins in SQLite
 * (`opencode.db`) rather than `auth.json`, so environment-variable keys
 * (`OPENCODE_API_KEY`, `MELIOUS_API_KEY`, `OPENROUTER_API_KEY`) are the
 * canonical V2 credential mechanism and win by fingerprint; `auth.json` is
 * kept only as a legacy pre-migration fallback.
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

/** The provider in an OpenCode model argument, or null for a malformed argument. */
function parseModel(value: string) {
  const match =
    /^([a-z][a-z0-9-]*)\/[A-Za-z0-9._:+-]+(?:\/[A-Za-z0-9._:+-]+)*(?:#([A-Za-z0-9._:+-]+))?$/u.exec(
      value,
    );
  const provider = match?.[1];
  return match?.[0] === value && provider !== undefined
    ? { provider, hasVariant: match[2] !== undefined }
    : null;
}

function model(value: string): string[] {
  return ["-m", value];
}

/** OpenCode 2.x has no standalone effort flag; `passCommand` folds effort into `-m <provider/model#variant>`. */
function effort(_value: string): string[] {
  return [];
}

/** The model option for `opencode run`, folding `effort` into OpenCode 2.x's `#variant` suffix when `model` is set. */
function passModelWords(request: {
  model?: string | null;
  effort?: string | null;
}): string[] {
  if (request.model == null) return [];
  if (request.effort == null) return model(request.model);
  const base = request.model.split("#")[0] ?? request.model;
  return model(`${base}#${request.effort}`);
}

/** A short non-empty single-line title for `opencode run --title`, guarded against flag-like leading dashes. */
function passTitle(prompt: string): string {
  const single = prompt.replace(/\s+/g, " ").trim();
  const safe =
    single === ""
      ? DEFAULT_TITLE
      : single.startsWith("-")
        ? `jig: ${single}`
        : single;
  return safe.length > MAX_TITLE ? `${safe.slice(0, MAX_TITLE - 1)}…` : safe;
}

const DATA = join("data", "opencode");

const environment: HarnessEnvironment = {
  directoryVariable: OPENCODE_HOME,
  accountVariables,
  launchUnset: ["PWD"],
  providerPin,
  headlessVariables,
  providerPinFiles,
  skillsDirectory: "config/opencode/skills",
  hostFiles,
  // A private server, never the host's background service, deletes the session and its child sessions.
  sessionRemoval: (session) =>
    isOpenCodeSession(session)
      ? ["opencode", "session", "delete", "--standalone", session]
      : null,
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
  telemetry: true,
  readOnlySandbox: false,
};

/** Where a model option goes: after `run` or `mini`, else after the program. */
function routeAt(argv: readonly string[]): number {
  return argv[1] === "run" || argv[1] === "mini" ? 2 : 1;
}

export const opencode: AgentHarness = {
  name: NAME,
  label: "OpenCode",
  program: "opencode",
  runtime: "opencode",
  runningSession: (env) => {
    if (env.OPENCODE !== "1") return null;
    const pid = env.OPENCODE_PID;
    return { session: pid && /^[1-9]\d*$/.test(pid) ? `pid:${pid}` : null };
  },
  identify: () => ({
    name: NAME,
    label: "OpenCode",
    program: "opencode",
    runtime: "opencode",
    versions: { minimum: OPENCODE_MIN_VERSION },
  }),
  passCommand: (request: PassRequest) => [
    "opencode",
    "run",
    "--standalone",
    "--archived",
    "--format",
    "json",
    "--title",
    passTitle(request.prompt),
    ...passModelWords(request),
    ...(request.bypass === true ? [OPENCODE_AUTO] : []),
    ...(request.hostArgs ?? []),
    request.prompt,
  ],
  interactiveCommand: (request: InteractiveRequest) => [
    "opencode",
    "mini",
    "--standalone",
    ...(request.model == null ? [] : model(request.model)),
    "--prompt",
    request.prompt,
  ],
  resumeCommand: (session) => [
    "opencode",
    "--standalone",
    "--session",
    session,
  ],
  skillPrompt: (invocation) =>
    namedSkillPrompt(invocation.replace(/^\/jig:/, "/")),
  model,
  effort,
  modelFlags: ["--model", "-m"],
  parseProviderModel: parseModel,
  withModel: (argv, value) => {
    const at = routeAt(argv);
    return [...argv.slice(0, at), ...model(value), ...argv.slice(at)];
  },
  environment,
  accountIdentity,
  wallReader: null,
  transcript: () => null,
  usage: openCodeUsage,
  classifyStop: openCodeStop,
  permissionRequestScan: openCodePermissionRequestScanner,
  capabilities,
  telemetry: {
    sessionFiles: () =>
      failed(
        "not-supplied",
        "OpenCode keeps its sessions in its own database, which Jig does not read",
      ),
    reader: openCodeTelemetryReader,
  },
};
