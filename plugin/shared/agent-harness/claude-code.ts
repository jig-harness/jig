/**
 * Claude Code behind the agent-harness interface (`port.ts`).
 *
 * A headless pass is `claude -p <prompt>`, with the session id the launch
 * minted (`--session-id`), the model and effort, then the host's
 * `drive.pass_args` before `-p`. A plugin skill runs from its slash
 * command, so a prompt carries the invocation as written. A launch sets the
 * account's directory in `CLAUDE_CONFIG_DIR`; Claude Code marks its own
 * sessions with `CLAUDECODE`. Its walls are read by drive-pr's Claude quota
 * adapter, keyed `claude`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { swallow } from "../errors.ts";
import { failed } from "../outcome.ts";
import { resolved, tokenFingerprint, unresolved } from "./account-identity.ts";
import { normalizeRoleKey } from "./role-key.ts";
import { routeWords } from "./route-words.ts";
import {
  claudeCodeUsage,
  claudeCodeUsageBySource,
} from "./transcript-usage.ts";
import { claudeCodeSessionFiles } from "./session-files.ts";
import { claudeCodeTelemetryReader } from "./session-telemetry.ts";
import type {
  AccountIdentity,
  AgentHarness,
  HarnessCapabilities,
  HarnessEnvironment,
  InteractiveRequest,
  PassRequest,
  SubagentTranscript,
  TranscriptQuery,
} from "./port.ts";
import { CLAUDE_CODE_RUNTIME } from "./port.ts";

const NAME = "claude";

type Env = Record<string, string | undefined>;

/**
 * The first Claude Code release whose CLI takes Jig's catalog model ids, and
 * therefore the one whose subscription passes can be given them for Jig's own
 * defaults. An older client, or a launcher that does not identify its
 * version, keeps the family alias.
 */
export const CLAUDE_MODEL_ID_MIN_VERSION = "2.1.285";

/** A plain `major.minor.patch` version found in `--version` output. */
function versionOf(text: string): [number, number, number] | null {
  for (const part of text.split(/[\\/]+/)) {
    const match = /\bv?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s/\\]*)?/.exec(part);
    if (match !== null)
      return [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  return null;
}

/** A `major.minor.patch` version from a recognized Claude Code installation path (`.../claude/versions/<ver>...`). */
function pathVersion(program: string): [number, number, number] | null {
  const match =
    /(?:^|[\\/])claude[\\/]versions[\\/]v?(\d+)\.(\d+)\.(\d+)(?:[-+][^\\/]+)?(?:[\\/]claude(?:\.exe)?)?$/i.exec(
      program,
    );
  return match === null
    ? null
    : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is at least `minimum`. */
function versionAtLeast(
  version: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    const a = version[i] as number;
    const b = minimum[i] as number;
    if (a !== b) return a > b;
  }
  return true;
}

/** A variable that sends Claude Code to a custom endpoint or another provider. */
function routesElsewhere(name: string, value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  const upper = name.toUpperCase();
  return upper === "ANTHROPIC_BASE_URL" || upper.startsWith("CLAUDE_CODE_USE_");
}

/**
 * A variable that chooses the model Claude Code resolves a family alias or
 * its default to. A client given one keeps the alias, so the mapping the
 * account or checkout selected still applies.
 */
function mapsModel(name: string, value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  const upper = name.toUpperCase();
  return (
    upper === "ANTHROPIC_MODEL" ||
    upper === "ANTHROPIC_SMALL_FAST_MODEL" ||
    /^ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL$/.test(upper)
  );
}

/**
 * The settings files whose `env` a Claude Code pass started in `cwd` reads:
 * the account's (`CLAUDE_CONFIG_DIR`, else `~/.claude`), then the checkout's
 * shared and local settings.
 */
function settingsFiles(env: Env, cwd: string): string[] {
  const configDir = env.CLAUDE_CONFIG_DIR;
  const dir =
    configDir !== undefined && configDir !== ""
      ? configDir
      : join(env.HOME ?? homedir(), ".claude");
  return [
    join(dir, "settings.json"),
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
  ];
}

/** Parse a Claude settings JSON document and return its `env` map, or `null` when invalid. */
function parseSettingsEnv(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    swallow(error, "a settings file does not parse, so the route is not known");
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;
  const value = (parsed as Record<string, unknown>).env;
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}

/**
 * The `env` a settings file sets: empty when the file is missing or sets
 * none, `null` when it cannot be read or parsed, since then the route it
 * selects is not known.
 */
function settingsEnv(path: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    swallow(error, "a settings file does not read, so the route is not known");
    return null;
  }
  return parseSettingsEnv(text);
}

/** Values passed to `--settings <value>` or `--settings=<value>` before `--`; `null` if dangling. */
function settingsArgs(argv: readonly string[]): string[] | null {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word === "--") break;
    if (word === "--settings") {
      if (i + 1 >= argv.length) return null;
      out.push(argv[++i] as string);
    } else if (word.startsWith("--settings=")) {
      out.push(word.slice("--settings=".length));
    }
  }
  return out;
}

/** The `env` an explicit `--settings` argument (inline JSON or file path) sets, or `null` if unreadable. */
function settingsArgEnv(
  spec: string,
  cwd: string,
): Record<string, unknown> | null {
  const trimmed = spec.trimStart();
  if (trimmed === "") return null;
  if (trimmed.startsWith("{")) return parseSettingsEnv(trimmed);
  try {
    return parseSettingsEnv(readFileSync(resolve(cwd, spec), "utf8"));
  } catch (error) {
    swallow(error, "an explicit --settings file does not read");
    return null;
  }
}

/** All settings `env` maps a Claude Code pass reads: ambient files plus explicit `--settings` arguments. */
function allSettingsEnvs(
  env: Env,
  cwd: string,
  argv?: readonly string[],
): Array<Record<string, unknown> | null> {
  const envs = settingsFiles(env, cwd).map(settingsEnv);
  if (argv === undefined) return envs;
  const specs = settingsArgs(argv);
  if (specs === null) return [...envs, null];
  return [...envs, ...specs.map((spec) => settingsArgEnv(spec, cwd))];
}

/**
 * Whether a Claude Code pass started in `cwd` may use a custom endpoint
 * or another provider. A setting in the environment, settings files or
 * explicit `--settings` arguments can select the route, and unreadable
 * settings leave it unknown.
 */
export function claudeProviderRouted(
  env: Env = process.env,
  cwd: string = process.cwd(),
  argv?: readonly string[],
): boolean {
  if (Object.entries(env).some(([name, value]) => routesElsewhere(name, value)))
    return true;
  return allSettingsEnvs(env, cwd, argv).some(
    (read) =>
      read === null ||
      Object.entries(read).some(([name, value]) =>
        routesElsewhere(name, value),
      ),
  );
}

/**
 * Whether every settings source a pass started in `cwd` reads leaves the
 * subscription endpoint and the client's own alias resolution in place: none
 * sets a custom endpoint, a provider switch or a model mapping, and each
 * present one reads.
 */
function settingsKeepSubscription(
  env: Env,
  cwd: string,
  argv?: readonly string[],
): boolean {
  return allSettingsEnvs(env, cwd, argv).every(
    (read) =>
      read !== null &&
      !Object.entries(read).some(
        ([name, value]) =>
          routesElsewhere(name, value) || mapsModel(name, value),
      ),
  );
}

/** Environment variables withheld from a `--version` probe so live account state and credentials stay untouched. */
const PROBE_ENV_OMIT =
  /^(CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_.*|ANTHROPIC_.*|DRIVE_PR_.*|JIG_.*|ORCA_.*|CONDUCTOR_.*|OP_.*|GH_TOKEN|GITHUB_TOKEN|XDG_(CONFIG|DATA|STATE)_HOME)$/i;

/** A scrubbed environment for `--version` discovery without live account directories or credentials. */
function probeEnv(env: Env): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && !PROBE_ENV_OMIT.test(key)) out[key] = value;
  if (process.platform !== "win32")
    out.CLAUDE_CONFIG_DIR = "/dev/null/jig-version-probe";
  return out;
}

/** The longest a `--version` probe of the pass's executable may run. */
const VERSION_PROBE_MS = 750;

/**
 * The first line the pass's own `claude` executable prints for `--version`,
 * or `""` when it does not start, fails, or takes longer than
 * `VERSION_PROBE_MS`.
 */
function reportedVersion(program: string, env: Env, cwd: string): string {
  const ran = spawnSync(program, ["--version"], {
    cwd,
    env: probeEnv(env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: VERSION_PROBE_MS,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  });
  if (ran.error !== undefined || ran.status !== 0) {
    swallow(
      ran.error ?? new Error((ran.stderr ?? "").slice(-500)),
      "the pass's claude did not report its version",
    );
    return "";
  }
  return (ran.stdout ?? "").split("\n")[0] ?? "";
}

/**
 * Whether the Claude Code executable names a supported release in its path
 * or its `--version` output, and the pass uses the subscription route and
 * the client's default alias resolution. An unidentified launcher or an
 * unknown route keeps the alias.
 */
export function claudeModelIds(
  program: string | undefined,
  env: Env = process.env,
  cwd: string = process.cwd(),
  argv?: readonly string[],
): boolean {
  if (
    program === undefined ||
    !/^claude(\.exe)?$/i.test(basename(program)) ||
    (env.JIG_PROVIDER_IDENTITY ?? "") !== "" ||
    (env.JIG_PROVIDER_MODEL ?? "") !== "" ||
    Object.entries(env).some(
      ([name, value]) => routesElsewhere(name, value) || mapsModel(name, value),
    ) ||
    !settingsKeepSubscription(env, cwd, argv)
  )
    return false;
  const minimum = CLAUDE_MODEL_ID_MIN_VERSION.split(".").map(Number) as [
    number,
    number,
    number,
  ];
  const version =
    pathVersion(program) ?? versionOf(reportedVersion(program, env, cwd));
  return version !== null && versionAtLeast(version, minimum);
}

/** The most project directories a transcript search reads. */
const SEARCH_ENTRIES = 5000;

/**
 * `$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json` when unset: the
 * variable relocates the whole configuration directory `.claude.json` lives
 * in, the same override the quota adapter's `projects/` read honours.
 */
function effectiveClaudeJsonPath(env: Env): string {
  const configDir = env.CLAUDE_CONFIG_DIR;
  return configDir !== undefined && configDir !== ""
    ? join(configDir, ".claude.json")
    : join(homedir(), ".claude.json");
}

/** `oauthAccount.emailAddress` from a `.claude.json` file, or `null` when the file is missing, unparsable or carries none. */
function readOauthAccountEmail(path: string): string | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    swallow(error, "no .claude.json to read an account from");
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    swallow(error, ".claude.json does not read as JSON");
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const oauthAccount = (parsed as Record<string, unknown>).oauthAccount;
  if (typeof oauthAccount !== "object" || oauthAccount === null) return null;
  const email = (oauthAccount as Record<string, unknown>).emailAddress;
  return typeof email === "string" && email !== "" ? email : null;
}

/**
 * The Claude identity from the effective `.claude.json`, or, when
 * `CLAUDE_CODE_OAUTH_TOKEN` is set, from the token itself.
 *
 * The token, when set, is the account in effect, and `oauthAccount` can be
 * stale relative to it: an account-switching wrapper mints the token from
 * the account active in its own state, while `.claude.json` reflects the last
 * login. An opaque token cannot be turned into an account without a network
 * round-trip, so the token's fingerprint is the account and `oauthAccount`'s
 * read is a hedged hint in `provenance`. `ANTHROPIC_API_KEY` is API billing,
 * a different mode from a subscription, and gets the same fingerprint.
 */
function accountIdentity(env: Env): AccountIdentity {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
  if (token !== "") {
    const email = readOauthAccountEmail(effectiveClaudeJsonPath(env));
    const hint =
      email !== null
        ? `; oauthAccount reads ${email}, which may be a different, staler account than the token's`
        : "";
    return resolved(
      NAME,
      `token:${tokenFingerprint(token)}`,
      `CLAUDE_CODE_OAUTH_TOKEN${hint}`,
    );
  }
  const apiKey = env.ANTHROPIC_API_KEY ?? "";
  if (apiKey !== "")
    return resolved(
      NAME,
      `api-key:${tokenFingerprint(apiKey)}`,
      "ANTHROPIC_API_KEY",
    );
  const path = effectiveClaudeJsonPath(env);
  const email = readOauthAccountEmail(path);
  if (email === null)
    return unresolved(
      NAME,
      "oauthAccount",
      `no oauthAccount.emailAddress in ${path}`,
    );
  return resolved(NAME, email, "oauthAccount");
}

function sessionWords(sessionId: string | null | undefined): string[] {
  return sessionId == null ? [] : ["--session-id", sessionId];
}

function model(value: string): string[] {
  return ["--model", value];
}

function effort(value: string): string[] {
  return ["--effort", value];
}

function route(request: {
  model?: string | null;
  effort?: string | null;
}): string[] {
  return routeWords(request, model, effort);
}

const ONE_MILLION_TOKENS = 1_000_000;

function contextWindowVariables(
  contextWindow: number,
  model?: string,
): Record<string, string> {
  return {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow),
    ...(model !== undefined &&
    /\[1m\]/i.test(model) &&
    contextWindow < ONE_MILLION_TOKENS
      ? { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" }
      : {}),
  };
}

const environment: HarnessEnvironment = {
  directoryVariable: "CLAUDE_CONFIG_DIR",
  accountVariables: (configDir) => ({ CLAUDE_CONFIG_DIR: configDir }),
  launchUnset: [
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    "CLAUDE_CODE_DISABLE_1M_CONTEXT",
  ],
  providerPin: () => null,
  providerPinFiles: () => null,
  providerPlugin: "claude-plugin",
  workspaceTrust: "claude-json",
  contextWindowVariables,
  credentialVariables: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  isSessionMarker: (variable) => variable === "CLAUDECODE",
  sessionMarkers: () => ({ CLAUDECODE: "1" }),
  sessionStores: [
    "projects",
    "file-history",
    "todos",
    "shell-snapshots",
    "session-env",
    "debug",
    "history.jsonl",
  ],
};

const capabilities: HarnessCapabilities = {
  turnCap: true,
  bypassOptIn: false,
  hostArgsAt: "launch",
  subscriptionLogin: true,
  signInProbe: true,
  backgroundTasks: true,
  subagents: true,
  hooks: true,
  slashCommands: true,
  permissionModes: true,
  structuredQuestion: true,
  usage: true,
  classifyStop: false,
  telemetry: true,
  readOnlySandbox: false,
};

/** Claude Code's transcript of the session under the account's directory, in any project. */
function transcript(query: TranscriptQuery): string | null {
  const root = join(query.configDir, "projects");
  let found: string | null = null;
  let entries = 0;
  query.walk(root, (entry) => {
    if (++entries > SEARCH_ENTRIES) return false;
    if (!entry.isDirectory()) return true;
    const path = join(root, entry.name, `${query.session}.jsonl`);
    if (existsSync(path)) found = path;
    return found === null;
  });
  return found;
}

/** The most entries a session's subagent directory is read for. */
const SUBAGENT_ENTRIES = 1000;

/** The role a subagent's metadata beside its transcript names (`agentType`), normalized to a bounded printable key; `null` when absent or unreadable. */
function subagentRole(path: string): string | null {
  try {
    const meta: unknown = JSON.parse(
      readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8"),
    );
    const role =
      typeof meta === "object" && meta !== null && "agentType" in meta
        ? meta.agentType
        : null;
    return normalizeRoleKey(role);
  } catch (error) {
    swallow(error, "a subagent's metadata names no role that reads");
    return null;
  }
}

/**
 * The transcripts of the session's subagents: Claude Code files each beside
 * the session's own, under `<session>/subagents/agent-<id>.jsonl`, with the
 * role it ran as in `agent-<id>.meta.json`. `null` when the directory
 * could not be listed whole: a failed read, or more entries than
 * `SUBAGENT_ENTRIES`.
 */
function subagentTranscripts(
  path: string,
  walk: TranscriptQuery["walk"],
): SubagentTranscript[] | null {
  if (!path.endsWith(".jsonl")) return [];
  const dir = join(path.slice(0, -".jsonl".length), "subagents");
  const found: SubagentTranscript[] = [];
  let entries = 0;
  let cut = false;
  const whole = walk(dir, (entry) => {
    if (++entries > SUBAGENT_ENTRIES) {
      cut = true;
      return false;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const file = join(dir, entry.name);
      found.push({ path: file, role: subagentRole(file) });
    }
    return true;
  });
  if (!whole || cut) return null;
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

const NOT_SUPPLIED = (operation: string) =>
  failed(
    "not-supplied" as const,
    `Claude Code's ${operation} is not read yet: no caller needs it`,
  );

export const claudeCode: AgentHarness = {
  name: NAME,
  label: "Claude Code",
  program: "claude",
  runtime: CLAUDE_CODE_RUNTIME,
  runningSession: (env) =>
    env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE
      ? { session: env.CLAUDE_CODE_SESSION_ID || null }
      : null,
  identify: () => ({
    name: NAME,
    label: "Claude Code",
    program: "claude",
    runtime: CLAUDE_CODE_RUNTIME,
    versions: null,
  }),
  passCommand: (request: PassRequest) => [
    "claude",
    ...sessionWords(request.sessionId),
    ...route(request),
    ...(request.hostArgs ?? []),
    "-p",
    request.prompt,
  ],
  interactiveCommand: (request: InteractiveRequest) => [
    "claude",
    ...sessionWords(request.sessionId),
    ...route(request),
    request.prompt,
  ],
  resumeCommand: (session) => ["claude", "--resume", session],
  skillPrompt: (invocation) => invocation,
  model,
  effort,
  modelFlags: ["--model"],
  withModel: (argv, value, firstAt) => {
    const at = firstAt ?? 1;
    return [...argv.slice(0, at), ...model(value), ...argv.slice(at)];
  },
  environment,
  accountIdentity,
  wallReader: NAME,
  transcript,
  subagentTranscripts,
  usage: claudeCodeUsage,
  usageBySource: claudeCodeUsageBySource,
  classifyStop: () => NOT_SUPPLIED("stop classification"),
  capabilities,
  telemetry: {
    sessionFiles: claudeCodeSessionFiles,
    reader: claudeCodeTelemetryReader,
  },
};
