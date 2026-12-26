// Scope: the doctor's report of what a standalone drive's pass can reach from
// here. A pass is a child of its driver, under the same account and in the
// same confinement, so what a child of this process can open the pass can
// open too. The probe opens a private place and closes it unread, opens one
// connection and sends nothing over it, and reads the names of the
// environment's variables. Every answer is a warning at most: a person
// decides what to accept.
import { harnessOfRuntime } from "../../../plugin/shared/agent-harness/index.ts";
import {
  codexBypassSetting,
  codexPassArgsSetting,
} from "../../../plugin/shared/drive/overlay.ts";
import type { Environment } from "./agent-env.ts";
import { type Address, connectionReach } from "./connection-probe.ts";
import { check } from "./doctor-tool.ts";
import type { DoctorCheck } from "./gc/last-run.ts";
import { placesReach, type Reach, untested } from "./place-probe.ts";
import type { InstallationRecord } from "./record.ts";

/** The platforms whose refusals the probe can tell from a missing answer. */
const PROBED: readonly string[] = ["linux", "darwin"];

/** An address no pass needs: a public resolver, by number, so that no name is looked up. */
const OUTSIDE: Address = { host: "1.1.1.1", port: 443 };

/** The names a credential usually goes by. */
const CREDENTIAL =
  /^(?:\w+_)?(?:(?:API)?KEY|ACCESS_KEY_ID|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PAT|DSN)$|^(?:DATABASE_URL|PGPASSWORD|SSH_AUTH_SOCK)$/i;

/** The variables that name a way out for a program without a direct one. */
const PROXY = /^(?:https?|all)_proxy$/i;

const FIX =
  'start drives from an account or a container that holds only what their work needs, or accept it: plugin/CONFIGURATION.md, section "A host\'s opt-in to bypass"';

type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

const CODEX_SANDBOX_MODES: ReadonlySet<string> = new Set<CodexSandboxMode>([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const DRIVE_SANDBOX_REASON =
  "this account reaches it, but drive.codex_pass_args sets a sandbox for a pass's commands, and the doctor cannot look from inside one";
const CODEX_CONFIG_REASON =
  "this account reaches it, but Codex's own configuration decides whether a sandbox holds a pass's commands, and the doctor cannot look from inside one";

const codexRejected = (why: string): string =>
  `this account reaches it, but drive.codex_pass_args ${why}, which Codex rejects`;

const codexUnresolved = (why: string): string =>
  `this account reaches it, but drive.codex_pass_args ${why}, so whether a sandbox holds a pass's commands could not be tested`;

const CODEX_EXIT_FLAGS: ReadonlySet<string> = new Set([
  "-h",
  "--help",
  "-V",
  "--version",
]);

/** Single-use boolean flags of `codex exec` 0.180.0 -> canonical option id. */
const CODEX_SINGLE_BOOL_FLAGS: Readonly<Record<string, string>> = {
  "--approve-for-me": "approve-for-me",
  "--not-so-yolo": "approve-for-me",
  "--dangerously-bypass-hook-trust": "dangerously-bypass-hook-trust",
  "--strict-config": "strict-config",
  "--oss": "oss",
  "--worktree": "worktree",
  "--skip-git-repo-check": "skip-git-repo-check",
  "--trust": "trust",
  "--ephemeral": "ephemeral",
  "--ignore-user-config": "ignore-user-config",
  "--ignore-rules": "ignore-rules",
  "--json": "json",
  "--experimental-json": "json",
  "--cloud": "cloud",
};

/** Repeatable / mutually overriding boolean flags of `codex exec` 0.180.0. */
const CODEX_REPEATABLE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--subagents",
  "--no-subagents",
  "--read-memories",
  "--no-read-memories",
]);

interface CodexValueOption {
  readonly id: string;
  readonly repeatable?: boolean;
  readonly values?: ReadonlySet<string>;
  readonly pattern?: RegExp;
}

const CODEX_VALUE_OPTIONS: ReadonlyMap<string, CodexValueOption> = new Map(
  (
    [
      [["--config", "-c"], { id: "config", repeatable: true }],
      [["--sandbox", "-s"], { id: "sandbox", values: CODEX_SANDBOX_MODES }],
      [["--profile", "-p"], { id: "profile", pattern: /^[A-Za-z0-9_-]+$/ }],
      [["--cd", "-C"], { id: "cd" }],
      [["--output-last-message", "-o"], { id: "output-last-message" }],
      [["--enable"], { id: "enable", repeatable: true }],
      [["--disable"], { id: "disable", repeatable: true }],
      [["--add-dir"], { id: "add-dir", repeatable: true }],
      [
        ["--web-search"],
        {
          id: "web-search",
          values: new Set(["disabled", "cached", "indexed", "live"]),
        },
      ],
      [
        ["--approvals-reviewer"],
        {
          id: "approvals-reviewer",
          values: new Set(["user", "auto-review", "auto_review"]),
        },
      ],
      [
        ["--reasoning-summary"],
        {
          id: "reasoning-summary",
          values: new Set(["auto", "concise", "detailed", "none"]),
        },
      ],
      [
        ["--verbosity"],
        { id: "verbosity", values: new Set(["low", "medium", "high"]) },
      ],
      [
        ["--cyber-access-program"],
        {
          id: "cyber-access-program",
          values: new Set(["standard", "daybreak_blue", "daybreak_red"]),
        },
      ],
      [
        ["--color"],
        { id: "color", values: new Set(["always", "never", "auto"]) },
      ],
      ...[
        "service-tier",
        "env",
        "effort",
        "remote",
        "remote-auth-token-env",
        "local-provider",
        "thread-source",
        "output-schema",
      ].map((id): [string[], CodexValueOption] => [[`--${id}`], { id }]),
    ] as [string[], CodexValueOption][]
  ).flatMap(([names, spec]) => names.map((name) => [name, spec] as const)),
);

/** Frozen top-level `-c`/`--config` keys in Codex 0.180.0 (`legacy_fields.rs` + `use_legacy_landlock`). */
const CODEX_CONFIG_KEYS: ReadonlySet<string> = new Set(
  [
    "agents allow_login_shell allow_symlinked_codex_home analytics approval_policy approvals_reviewer",
    "apps apps_mcp_product_sku audio auto_review background_terminal_max_timeout browser_use",
    "chatgpt_base_url check_for_update_on_startup cli_auth_credentials_store cloud code_mode",
    "compact_prompt computer_use daybreak default_permissions desktop developer_instructions",
    "disable_paste_burst experimental_compact_prompt_file experimental_realtime_start_instructions",
    "experimental_realtime_webrtc_call_base_url experimental_realtime_ws_backend_prompt",
    "experimental_realtime_ws_base_url experimental_realtime_ws_model",
    "experimental_realtime_ws_startup_context experimental_thread_store",
    "experimental_thread_store_endpoint experimental_use_unified_exec_tool features feedback file_opener",
    "forced_chatgpt_workspace_id forced_login_method ghost_snapshot goals hide_agent_reasoning history",
    "hooks include_apps_instructions include_collaboration_mode_instructions include_environment_context",
    "include_environment_context_time include_permissions_instructions instructions",
    "js_repl_node_module_dirs js_repl_node_path log_dir marketplaces mcp_enterprise_managed_auth",
    "mcp_oauth_callback_port mcp_oauth_callback_url mcp_oauth_credentials_store",
    "mcp_optional_startup_grace_ms mcp_servers memories model model_auto_compact_token_limit",
    "model_auto_compact_token_limit_scope model_catalog_json model_context_window model_instructions_file",
    "model_post_turn_compact_threshold_percent model_provider model_providers model_reasoning_effort",
    "model_reasoning_summary model_verbosity notice notify openai_base_url orchestrator oss_provider otel",
    "permissions personality plan_mode_reasoning_effort plugins profile profiles",
    "project_doc_fallback_filenames project_doc_max_bytes project_root_markers projects realtime",
    "responses responses_api_metadata review_model rollout_trace sandbox_mode sandbox_workspace_write",
    "service_tier shell_environment_policy show_raw_agent_reasoning skills sqlite_home",
    "suppress_unstable_features_warning thread_unload_delay_secs tool_output_token_limit tool_suggest",
    "tools tui use_legacy_landlock web_search windows",
  ]
    .join(" ")
    .split(" "),
);

interface CodexSandboxState {
  readonly seen: Set<string>;
  flagSandbox?: CodexSandboxMode;
  configSandbox?: { ok: true; mode: CodexSandboxMode } | { ok: false };
  hasDefaultPermissions: boolean;
}

/**
 * Parses a `-c`/`--config` override value the way Codex 0.180.0 does
 * (`codex-rs/utils/cli/src/config_override.rs`): TOML value first, then raw
 * string with leading and trailing ASCII quotes stripped.
 */
function parseCodexOverrideValue(raw: string): unknown {
  try {
    const parsed = Bun.TOML.parse(`_x_ = ${raw}`) as Record<string, unknown>;
    if ("_x_" in parsed) return parsed._x_;
  } catch {
    // Non-TOML fallback: strip leading and trailing `"` and `'`.
  }
  return raw.trim().replace(/^["']+|["']+$/g, "");
}

function hasNonEmptyTable(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasNonEmptyTable);
  return (
    Object.prototype.toString.call(value) === "[object Object]" &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

function configKeyProblem(key: string): string | undefined {
  if (key === "")
    return codexRejected("contains a -c/--config override with an empty key");
  const segments = key.split(".");
  if (
    segments.some((segment) => segment === "") ||
    !CODEX_CONFIG_KEYS.has(segments[0] as string)
  )
    return codexRejected("sets an unknown -c/--config key");
  if (key === "profile") return codexRejected("sets legacy -c profile");
  if (key.startsWith("sandbox_mode."))
    return codexRejected("sets an invalid sandbox_mode override");
  if (key.startsWith("default_permissions."))
    return codexRejected("sets an unknown -c/--config key");
  return undefined;
}

function recordConfigValue(
  key: string,
  value: unknown,
  state: CodexSandboxState,
): string | undefined {
  if (key === "sandbox_mode") {
    if (hasNonEmptyTable(value))
      return codexRejected("sets an invalid sandbox_mode override");
    const valid = typeof value === "string" && CODEX_SANDBOX_MODES.has(value);
    state.configSandbox = valid
      ? { ok: true, mode: value as CodexSandboxMode }
      : { ok: false };
    return undefined;
  }
  if (key === "default_permissions") {
    if (hasNonEmptyTable(value))
      return codexRejected("sets an unknown -c/--config key");
    state.hasDefaultPermissions = true;
  }
  return undefined;
}

function applyConfigOverride(
  entry: string,
  state: CodexSandboxState,
): string | undefined {
  const eq = entry.indexOf("=");
  if (eq === -1)
    return codexRejected("contains a -c/--config override without '='");
  const key = entry.slice(0, eq).trim();
  const problem = configKeyProblem(key);
  if (problem !== undefined) return problem;
  return recordConfigValue(
    key,
    parseCodexOverrideValue(entry.slice(eq + 1).trim()),
    state,
  );
}

type ParsedOption =
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "bool" }
  | {
      readonly kind: "value";
      readonly spec: CodexValueOption;
      readonly value: string;
      readonly step: number;
    };

const optionError = (reason: string): ParsedOption => ({
  kind: "error",
  reason,
});

const invalidValueError = (spec: CodexValueOption): string =>
  codexRejected(
    spec.id === "sandbox"
      ? "sets an invalid --sandbox value"
      : "has an invalid option value",
  );

function separateValue(
  args: readonly string[],
  i: number,
  spec: CodexValueOption,
): ParsedOption {
  const next = args[i + 1];
  if (next === undefined || next.startsWith("-"))
    return optionError(invalidValueError(spec));
  return { kind: "value", spec, value: next, step: 1 };
}

function parseBoolOption(word: string, seen: Set<string>): ParsedOption | null {
  if (CODEX_REPEATABLE_BOOL_FLAGS.has(word)) return { kind: "bool" };
  const id = CODEX_SINGLE_BOOL_FLAGS[word];
  if (id === undefined) return null;
  if (seen.has(id))
    return optionError(codexRejected("repeats a single-use option"));
  seen.add(id);
  return id === "cloud"
    ? optionError(codexUnresolved("uses --cloud or --remote"))
    : { kind: "bool" };
}

function parseLongOption(
  args: readonly string[],
  i: number,
  word: string,
  seen: Set<string>,
): ParsedOption {
  const bool = parseBoolOption(word, seen);
  if (bool !== null) return bool;
  const eq = word.indexOf("=");
  const flag = eq === -1 ? word : word.slice(0, eq);
  const spec = CODEX_VALUE_OPTIONS.get(flag);
  if (spec === undefined) {
    const isBoolWithValue =
      eq !== -1 &&
      (flag in CODEX_SINGLE_BOOL_FLAGS ||
        CODEX_REPEATABLE_BOOL_FLAGS.has(flag));
    return optionError(
      codexRejected(
        isBoolWithValue
          ? "has an invalid option value"
          : "has an unrecognized option",
      ),
    );
  }
  return eq !== -1
    ? { kind: "value", spec, value: word.slice(eq + 1), step: 0 }
    : separateValue(args, i, spec);
}

function parseShortOption(
  args: readonly string[],
  i: number,
  word: string,
): ParsedOption {
  const spec = CODEX_VALUE_OPTIONS.get(word.slice(0, 2));
  if (spec === undefined)
    return optionError(codexRejected("has an unrecognized option"));
  if (word.length === 2) return separateValue(args, i, spec);
  return {
    kind: "value",
    spec,
    value: word[2] === "=" ? word.slice(3) : word.slice(2),
    step: 0,
  };
}

function parseCodexOption(
  args: readonly string[],
  i: number,
  seen: Set<string>,
): ParsedOption {
  const word = args[i] as string;
  if (CODEX_EXIT_FLAGS.has(word))
    return optionError(codexUnresolved("asks for help or version"));
  if (word.startsWith("--")) return parseLongOption(args, i, word, seen);
  if (word.startsWith("-") && word.length >= 2)
    return parseShortOption(args, i, word);
  return optionError(codexRejected("has an unrecognized option"));
}

function valueMatches(spec: CodexValueOption, value: string): boolean {
  if (value === "") return false;
  if (spec.values !== undefined && !spec.values.has(value)) return false;
  return spec.pattern === undefined || spec.pattern.test(value);
}

function applyValueOption(
  spec: CodexValueOption,
  value: string,
  state: CodexSandboxState,
): string | undefined {
  if (!spec.repeatable && state.seen.has(spec.id))
    return codexRejected(
      spec.id === "sandbox"
        ? "repeats --sandbox"
        : "repeats a single-use option",
    );
  state.seen.add(spec.id);
  if (spec.id === "config") return applyConfigOverride(value, state);
  if (!valueMatches(spec, value)) return invalidValueError(spec);
  if (spec.id === "remote") return codexUnresolved("uses --cloud or --remote");
  if (spec.id === "env") return codexRejected("sets --env without --cloud");
  if (spec.id === "sandbox") state.flagSandbox = value as CodexSandboxMode;
  return undefined;
}

function parseCodexArgs(
  args: readonly string[],
  state: CodexSandboxState,
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const parsed = parseCodexOption(args, i, state.seen);
    if (parsed.kind === "error") return parsed.reason;
    if (parsed.kind !== "value") continue;
    const error = applyValueOption(parsed.spec, parsed.value, state);
    if (error !== undefined) return error;
    i += parsed.step;
  }
  return undefined;
}

function codexConflictReason(
  bypass: boolean,
  state: CodexSandboxState,
): string | undefined {
  const approveConflict =
    state.seen.has("approve-for-me") &&
    (bypass ||
      state.flagSandbox !== undefined ||
      state.seen.has("approvals-reviewer"));
  const worktreeConflict =
    state.seen.has("worktree") &&
    (state.seen.has("ephemeral") || state.seen.has("ignore-user-config"));
  if (approveConflict || worktreeConflict)
    return codexRejected("combines conflicting flags");
  if (state.configSandbox !== undefined && !state.configSandbox.ok)
    return codexRejected("sets an invalid sandbox_mode override");
  if (state.hasDefaultPermissions)
    return codexUnresolved("sets default_permissions");
  return undefined;
}

function effectiveCodexSandbox(
  bypass: boolean,
  state: CodexSandboxState,
): CodexSandboxMode | undefined {
  if (bypass) return "danger-full-access";
  if (state.flagSandbox !== undefined) return state.flagSandbox;
  if (state.seen.has("approve-for-me")) return "workspace-write";
  return state.configSandbox?.ok ? state.configSandbox.mode : undefined;
}

/**
 * Why the doctor cannot treat a Codex pass as running with full access, or
 * `undefined` when Codex 0.180.0 accepts the arguments and the effective
 * sandbox mode is `danger-full-access`.
 */
function codexSandboxReason(
  bypass: boolean,
  args: readonly string[],
): string | undefined {
  const state: CodexSandboxState = {
    seen: new Set(),
    hasDefaultPermissions: false,
  };
  const problem =
    parseCodexArgs(args, state) ?? codexConflictReason(bypass, state);
  if (problem !== undefined) return problem;
  const effective = effectiveCodexSandbox(bypass, state);
  if (effective === "danger-full-access") return undefined;
  return effective === undefined ? CODEX_CONFIG_REASON : DRIVE_SANDBOX_REASON;
}

/**
 * Why what this process reaches does not say what `tool`'s pass reaches, or
 * undefined. Codex runs a pass's commands in a sandbox of its own unless the
 * host turned that off. A tool's permission rules are no such boundary: a
 * command they allow runs as this account.
 */
function ownSandbox(tool: string): string | undefined {
  const harness = harnessOfRuntime(tool);
  if (!harness?.capabilities.readOnlySandbox) return undefined;
  try {
    return codexSandboxReason(
      codexBypassSetting(),
      codexPassArgsSetting() ?? [],
    );
  } catch {
    // The error can quote the setting; the configuration's own check names it.
    return "this account reaches it, but the drive's settings do not read, so whether Codex's own sandbox applies is unknown";
  }
}

/** One line of the report: what was found of each named thing, the reachable first. */
function reported(
  id: string,
  found: readonly (readonly [name: string, reach: Reach])[],
  sandbox: string | undefined,
): DoctorCheck {
  const named = (is: Reach["is"]) =>
    found.flatMap(([name, reach]) => (reach.is === is ? [name] : []));
  const parts = (["reachable", "denied", "absent"] as const).flatMap((is) => {
    const names = named(is).join(", ");
    if (names === "") return [];
    if (is === "reachable" && sandbox !== undefined)
      return [`could not be tested: ${names} (${sandbox})`];
    return [`${is === "absent" ? "not there" : is}: ${names}`];
  });
  const failed = found.flatMap(([name, reach]) =>
    reach.is === "untested" ? [`${name} (${reach.why})`] : [],
  );
  if (failed.length > 0)
    parts.push(`could not be tested: ${failed.join(", ")}`);
  const detail = parts.join("; ");
  if (named("reachable").length > 0 && sandbox === undefined)
    return check(id, "warn", detail, FIX);
  return check(
    id,
    failed.length > 0 || named("reachable").length > 0 ? "skip" : "pass",
    detail,
  );
}

/** The names of the variables that look like credentials; no value is part of it. */
function environmentCheck(id: string, env: Environment): DoctorCheck {
  const names = Object.keys(env)
    .filter((name) => env[name] && CREDENTIAL.test(name))
    .sort((a, b) => (a < b ? -1 : 1));
  return names.length === 0
    ? check(
        id,
        "pass",
        "no variable is named like a credential; one under another name is not noticed",
      )
    : check(id, "warn", `reachable: ${names.join(", ")}`, FIX);
}

/** For each recorded tool a drive has a pass for: the private places, the network and the credentials that pass can reach from here. */
export async function passReachChecks(
  record: InstallationRecord,
  {
    env = process.env as Environment,
    outside = OUTSIDE,
    platform = process.platform as string,
    probe = undefined as readonly string[] | undefined,
    timeoutSec = undefined as number | undefined,
    offline = false,
  } = {},
): Promise<DoctorCheck[]> {
  const tools = record.tools.filter(({ id }) => harnessOfRuntime(id) !== null);
  if (tools.length === 0)
    return [check("pass:*", "skip", "no recorded tool has a drive pass")];
  if (!PROBED.includes(platform))
    return [
      check(
        "pass:*",
        "skip",
        `what a drive's pass can reach is not probed on ${platform}`,
      ),
    ];
  const [direct, places] = await Promise.all([
    offline ? undefined : connectionReach(outside),
    placesReach(env, probe, timeoutSec),
  ]);
  const proxy = Object.keys(env).find((name) => env[name] && PROXY.test(name));
  const network =
    direct?.is === "denied" && proxy !== undefined
      ? untested(`no direct connection, but ${proxy} names a proxy`)
      : direct;
  const address = `${outside.host}:${outside.port}, the one address asked, which no pass needs; asked with one connection, nothing sent; --offline leaves it out`;
  return tools.flatMap(({ id }) => {
    const sandbox = ownSandbox(id);
    return [
      reported(
        `pass:${id}:places`,
        places.map(([place, reach]) => [`~/${place}`, reach]),
        sandbox,
      ),
      network === undefined
        ? check(
            `pass:${id}:network`,
            "skip",
            "could not be tested (switched off)",
          )
        : reported(`pass:${id}:network`, [[address, network]], sandbox),
      environmentCheck(`pass:${id}:environment`, env),
    ];
  });
}
