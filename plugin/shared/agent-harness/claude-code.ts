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
import { basename, join } from "node:path";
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

/** A plain `major.minor.patch` version found in a path segment or version text. */
function versionOf(text: string): [number, number, number] | null {
  for (const part of text.split(/[\\/]+/)) {
    const match = /\bv?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s/\\]*)?/.exec(part);
    if (match !== null)
      return [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  return null;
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

/**
 * The `env` a settings file sets: empty when the file is missing or sets
 * none, `null` when it cannot be read or parsed, since then the route it
 * selects is not known.
 */
function settingsEnv(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    swallow(error, "a settings file does not read, so the route is not known");
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = (parsed as Record<string, unknown>).env;
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

/**
 * Whether a Claude Code pass started in `cwd` is sent to a custom endpoint
 * or another provider: by a variable in the environment, or in the `env` of
 * the account's or the checkout's settings. Only the variable names are
 * read, never their values beyond being set.
 */
export function claudeProviderRouted(
  env: Env = process.env,
  cwd: string = process.cwd(),
): boolean {
  if (Object.entries(env).some(([name, value]) => routesElsewhere(name, value)))
    return true;
  return settingsFiles(env, cwd).some((path) => {
    const read = settingsEnv(path);
    return (
      read !== null &&
      Object.entries(read).some(([name, value]) => routesElsewhere(name, value))
    );
  });
}

/**
 * Whether every settings file a pass started in `cwd` reads leaves the
 * subscription endpoint and the client's own alias resolution in place: none
 * sets a custom endpoint, a provider switch or a model mapping, and each
 * present one reads.
 */
function settingsKeepSubscription(env: Env, cwd: string): boolean {
  return settingsFiles(env, cwd).every((path) => {
    const read = settingsEnv(path);
    return (
      read !== null &&
      !Object.entries(read).some(
        ([name, value]) =>
          routesElsewhere(name, value) || mapsModel(name, value),
      )
    );
  });
}

/** The longest a `--version` probe of the pass's executable may run. */
const VERSION_PROBE_MS = 5000;

/**
 * The first line the pass's own `claude` executable prints for `--version`,
 * or `""` when the program is not `claude`, does not start, fails, or takes
 * longer than `VERSION_PROBE_MS`.
 */
function reportedVersion(program: string, env: Env, cwd: string): string {
  if (!/^claude(\.exe)?$/i.test(basename(program))) return "";
  const ran = spawnSync(program, ["--version"], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: VERSION_PROBE_MS,
  });
  if (ran.error !== undefined || ran.status !== 0) {
    swallow(
      ran.error ?? new Error((ran.stderr ?? "").slice(-500)),
      "the pass's claude reports no version, so its path or variables decide",
    );
    return "";
  }
  return (ran.stdout ?? "").split("\n")[0] ?? "";
}

/**
 * Whether a Claude Code subscription client's CLI takes catalog model ids:
 * the executable the pass starts names a supported release, in its path or
 * in what it prints for `--version` (else, when it reports none, the
 * client's `CLAUDE_CODE_EXECPATH` or `CLAUDE_CODE_VERSION` does), and no
 * provider account, custom endpoint, provider switch or model mapping
 * applies to the pass, in the
 * environment or in the account's or the checkout's (`cwd`) settings. A
 * provider account pins its own model or resolves its alias itself, and a
 * model mapping is the account's own choice for the alias; an alias-only
 * launcher, or a route that cannot be read, keeps the existing alias.
 */
export function claudeModelIds(
  program = "",
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): boolean {
  if (
    (env.JIG_PROVIDER_IDENTITY ?? "") !== "" ||
    (env.JIG_PROVIDER_MODEL ?? "") !== "" ||
    Object.entries(env).some(
      ([name, value]) => routesElsewhere(name, value) || mapsModel(name, value),
    )
  )
    return false;
  const minimum = CLAUDE_MODEL_ID_MIN_VERSION.split(".").map(Number) as [
    number,
    number,
    number,
  ];
  for (const candidate of [
    program,
    () => reportedVersion(program, env, cwd),
    env.CLAUDE_CODE_EXECPATH ?? "",
    env.CLAUDE_CODE_VERSION ?? "",
  ]) {
    const text = typeof candidate === "function" ? candidate() : candidate;
    if (text === "") continue;
    const version = versionOf(text);
    if (version !== null)
      return (
        versionAtLeast(version, minimum) && settingsKeepSubscription(env, cwd)
      );
  }
  return false;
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
