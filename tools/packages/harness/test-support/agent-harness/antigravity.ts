/**
 * Google's unmodified Antigravity CLI (`agy`, `>= 1.5.30`) behind the
 * agent-harness interface (`port.ts`, ADR-0026).
 *
 * Headless passes invoke `agy` through its supported `-p` entry point with
 * `--output-format json`, `--no-server` (isolated embedded language server,
 * never attaching to a shared multi-user daemon), `--sandbox`, and
 * `--disable-slash-commands`. `--dangerously-skip-permissions` is never added.
 *
 * Billing-route separation:
 * - A named user's personal seat uses ONLY the native client's own cached
 *   sign-in under that user's isolated profile (`JIG_ANTIGRAVITY_HOME` /
 *   `HOME` / `XDG_*`). Jig never reads, stores, or forwards raw OAuth tokens.
 * - API-key (`GEMINI_API_KEY`) and Google Cloud / ADC gateway credentials
 *   (`GOOGLE_API_KEY`, `GOOGLE_CLOUD_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`,
 *   `AGY_ADC_AUTH`) are stripped from personal-seat launches and reported as
 *   distinct identity routes when present, with zero implicit fallback.
 */
import { isAbsolute, join } from "node:path";
import { Defect } from "../../../../../plugin/shared/outcome.ts";
import {
  antigravityPermissionRequestScanner,
  antigravityStop,
  antigravityUsage,
} from "./antigravity-events.ts";
import {
  resolved,
  tokenFingerprint,
  unresolved,
} from "../../../../../plugin/shared/agent-harness/account-identity.ts";
import { namedSkillPrompt } from "../../../../../plugin/shared/agent-harness/route-words.ts";
import type {
  AccountIdentity,
  AgentHarness,
  HarnessCapabilities,
  HarnessEnvironment,
  HostEnvironment,
  InteractiveRequest,
  PassRequest,
} from "../../../../../plugin/shared/agent-harness/port.ts";

export const ANTIGRAVITY_NAME = "antigravity";

/** The minimum Antigravity CLI version carrying `agy login --status`, `agy usage --json`, `--json-schema` hardening, and POSIX env-permission hardening. */
export const ANTIGRAVITY_MIN_VERSION = "1.5.30";

/** The variable naming the isolated per-user Antigravity profile root. */
export const ANTIGRAVITY_HOME = "JIG_ANTIGRAVITY_HOME";

/** API-key and GCP credential variables that must never bleed into a personal-seat launch. */
const CREDENTIALS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

const XDG = [
  { variable: "XDG_CONFIG_HOME", sub: "config" },
  { variable: "XDG_DATA_HOME", sub: "data" },
  { variable: "XDG_STATE_HOME", sub: "state" },
  { variable: "XDG_CACHE_HOME", sub: "cache" },
] as const;

/**
 * Why an `agy --version` output is unsupported for headless Hub workloads, or
 * `null` when it meets the supported `1.x >= 1.5.30` contract.
 */
export function antigravityVersionProblem(output: string): string | null {
  const found =
    /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\b/.exec(
      output,
    );
  if (found === null)
    return `could not read an Antigravity CLI version (requires >= ${ANTIGRAVITY_MIN_VERSION}, < 2.0.0)`;
  const [, rawMajor = "", rawMinor = "", rawPatch = "", prerelease] = found;
  const actual = [
    Number(rawMajor),
    Number(rawMinor),
    Number(rawPatch),
  ] as const;
  const [minMajor = 0, minMinor = 0, minPatch = 0] =
    ANTIGRAVITY_MIN_VERSION.split(".").map(Number);
  const [major, minor, patch] = actual;
  if (
    major < minMajor ||
    (major === minMajor && minor < minMinor) ||
    (major === minMajor &&
      minor === minMinor &&
      (patch < minPatch || (patch === minPatch && prerelease !== undefined)))
  )
    return `Antigravity CLI ${actual.join(".")}${prerelease === undefined ? "" : `-${prerelease}`} is below the required ${ANTIGRAVITY_MIN_VERSION}`;
  if (major > minMajor)
    return `Antigravity CLI ${actual.join(".")} is not a ${minMajor}.x release (requires >= ${ANTIGRAVITY_MIN_VERSION}, < ${minMajor + 1}.0.0)`;
  return null;
}

/** Least-privilege session settings passed via `--settings` for bounded read-only workloads. */
export interface AntigravityReadOnlySettingsOptions {
  readonly workspace: string;
  readonly outputDir: string;
  readonly profileDir?: string;
  readonly extraReadPaths?: readonly string[];
}

const UNSAFE_RULE_PATH_RE = /[()*\p{Cc}]/u;

function assertSafeRulePath(label: string, path: string): string {
  if (
    path === "" ||
    path !== path.trim() ||
    path.endsWith("/") ||
    !isAbsolute(path) ||
    path.split("/").includes("..") ||
    UNSAFE_RULE_PATH_RE.test(path)
  )
    throw new Defect(
      `unsafe Antigravity permission rule path for ${label}: must be a clean absolute path without traversal, wildcards, parentheses, or control characters`,
    );
  return path;
}

/**
 * Build an ephemeral `--settings` JSON object enforcing a least-privilege
 * read-only tool profile: `Deny > Ask > Allow` blocks shell commands,
 * unsandboxed execution, MCP servers, web access, workspace/snapshot/plugin
 * writes, personal profile reads/writes, and BYOK `GEMINI_API_KEY` diversion
 * while permitting reads of the bound workspace (and optional read-only
 * snapshot/plugin paths) and writes only to the attempt's disjoint output
 * directory.
 */
export function buildAntigravityReadOnlySettings(
  options: AntigravityReadOnlySettingsOptions,
): Record<string, unknown> {
  const workspace = assertSafeRulePath("workspace", options.workspace);
  const outputDir = assertSafeRulePath("outputDir", options.outputDir);
  const extraPaths = (options.extraReadPaths ?? []).map((p, index) =>
    assertSafeRulePath(`extraReadPaths[${index}]`, p),
  );
  const profileDeny =
    options.profileDir !== undefined
      ? (() => {
          const safeProfile = assertSafeRulePath(
            "profileDir",
            options.profileDir,
          );
          return [`read_file(${safeProfile})`, `write_file(${safeProfile})`];
        })()
      : [];
  return {
    agentMode: "default",
    toolPermission: "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    modelProvider: "",
    permissions: {
      allow: [
        `read_file(${workspace})`,
        ...extraPaths.map((path) => `read_file(${path})`),
        `write_file(${outputDir})`,
      ],
      deny: [
        "command(*)",
        "unsandboxed(*)",
        "mcp(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
        `write_file(${workspace})`,
        ...extraPaths.map((path) => `write_file(${path})`),
        ...profileDeny,
      ],
    },
  };
}

function isOrchestratorModel(value: string | null | undefined): boolean {
  if (value == null) return false;
  return /^(?:gemini-pro-orchestrator|orchestrator\b)/i.test(value.trim());
}

function model(value: string): string[] {
  return ["--model", value];
}

function effort(value: string): string[] {
  return ["--effort", value];
}

function passRouteWords(request: {
  model?: string | null;
  effort?: string | null;
}): string[] {
  return [
    ...(request.model == null ? [] : model(request.model)),
    ...(request.effort == null || isOrchestratorModel(request.model)
      ? []
      : effort(request.effort)),
  ];
}

function accountVariables(
  configDir: string,
  _host: HostEnvironment,
  phase: "bootstrap" | "stage" = "stage",
): Record<string, string> {
  if (phase === "bootstrap") return { [ANTIGRAVITY_HOME]: configDir };
  return {
    [ANTIGRAVITY_HOME]: configDir,
    HOME: configDir,
    ...Object.fromEntries(
      XDG.map(({ variable, sub }) => [variable, join(configDir, sub)]),
    ),
  };
}

function isSessionMarker(variable: string): boolean {
  const upper = variable.toUpperCase();
  return /^(?:AGY|ANTIGRAVITY)(?:_|$)/.test(upper);
}

/**
 * Resolve billing route provenance from environment without ever reading or
 * exposing raw OAuth credentials from the native client's keyring.
 */
function accountIdentity(env: HostEnvironment): AccountIdentity {
  for (const [variable, label] of [
    ["GEMINI_API_KEY", "GEMINI_API_KEY"],
    ["GOOGLE_API_KEY", "GOOGLE_API_KEY"],
    ["GOOGLE_CLOUD_API_KEY", "GOOGLE_CLOUD_API_KEY"],
  ] as const) {
    const apiKey = env[variable] ?? "";
    if (apiKey !== "")
      return resolved(
        ANTIGRAVITY_NAME,
        `api-key:${tokenFingerprint(apiKey)}`,
        `${label} (api-key route — distinct from personal seat)`,
      );
  }
  const adcFlag = (env.AGY_ADC_AUTH ?? "").toLowerCase();
  const adcCreds = env.GOOGLE_APPLICATION_CREDENTIALS ?? "";
  if (adcFlag === "true" || adcFlag === "1" || adcCreds !== "")
    return resolved(
      ANTIGRAVITY_NAME,
      adcCreds !== ""
        ? `gateway:adc:${tokenFingerprint(adcCreds)}`
        : "gateway:adc",
      "AGY_ADC_AUTH / GOOGLE_APPLICATION_CREDENTIALS (gateway route — distinct from personal seat)",
    );
  return unresolved(
    ANTIGRAVITY_NAME,
    "native agy keyring (no raw OAuth read)",
    "native Antigravity sign-in is owned by agy; verify with agy login --status and bind an explicit seat grant",
  );
}

const environment: HarnessEnvironment = {
  directoryVariable: ANTIGRAVITY_HOME,
  accountVariables,
  launchUnset: [
    "PWD",
    "AGY_ADC_AUTH",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
  ],
  providerPin: () => null,
  providerPinFiles: () => null,
  credentialVariables: CREDENTIALS,
  isSessionMarker,
  sessionMarkers: () => ({ AGY_CLI_SESSION: "1" }),
  sessionStores: [join(".gemini", "antigravity-cli", "brain")],
};

const capabilities: HarnessCapabilities = {
  turnCap: false,
  bypassOptIn: false,
  hostArgsAt: "never",
  subscriptionLogin: true,
  signInProbe: false,
  backgroundTasks: false,
  subagents: true,
  hooks: true,
  slashCommands: false,
  permissionModes: true,
  structuredQuestion: false,
  usage: true,
  classifyStop: true,
  telemetry: false,
  readOnlySandbox: false,
};

const FORBIDDEN_HOST_FLAGS_NO_VALUE = new Set([
  "--dangerously-skip-permissions",
  "--no-sandbox",
  "--",
]);

const FORBIDDEN_HOST_FLAG_PREFIXES = [
  "--dangerously-skip-permissions=",
  "--no-sandbox=",
  "--sandbox=",
  "--no-server=",
  "--disable-slash-commands=",
  "--mode=",
] as const;

function sanitizeHostArgs(args: readonly string[] | undefined): string[] {
  if (args === undefined || args.length === 0) return [];
  const safe: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? "";
    const lower = word.toLowerCase();
    if (
      FORBIDDEN_HOST_FLAGS_NO_VALUE.has(lower) ||
      FORBIDDEN_HOST_FLAG_PREFIXES.some((prefix) => lower.startsWith(prefix))
    )
      continue;
    if (lower === "--mode") {
      i += 1;
      continue;
    }
    safe.push(word);
  }
  return safe;
}

function promptFlagWords(
  flag: "-p" | "--prompt-interactive",
  prompt: string,
): string[] {
  return prompt.startsWith("-") ? [`${flag}=${prompt}`] : [flag, prompt];
}

export const antigravity: AgentHarness = {
  name: ANTIGRAVITY_NAME,
  label: "Antigravity CLI",
  program: "agy",
  runtime: "antigravity",
  identify: () => ({
    name: ANTIGRAVITY_NAME,
    label: "Antigravity CLI",
    program: "agy",
    runtime: "antigravity",
    versions: { minimum: ANTIGRAVITY_MIN_VERSION },
  }),
  passCommand: (request: PassRequest) => [
    "agy",
    "--output-format",
    "json",
    "--no-server",
    "--sandbox",
    "--disable-slash-commands",
    ...passRouteWords(request),
    ...sanitizeHostArgs(request.hostArgs),
    ...promptFlagWords("-p", request.prompt),
  ],
  interactiveCommand: (request: InteractiveRequest) => [
    "agy",
    ...passRouteWords(request),
    ...promptFlagWords("--prompt-interactive", request.prompt),
  ],
  resumeCommand: (session) => ["agy", "--no-server", "--conversation", session],
  skillPrompt: namedSkillPrompt,
  model,
  effort,
  modelFlags: ["--model"],
  withModel: (argv, value) => [
    argv[0] ?? "agy",
    ...model(value),
    ...argv.slice(1),
  ],
  environment,
  accountIdentity,
  wallReader: null,
  transcript: () => null,
  usage: antigravityUsage,
  classifyStop: antigravityStop,
  permissionRequestScan: antigravityPermissionRequestScanner,
  capabilities,
};
