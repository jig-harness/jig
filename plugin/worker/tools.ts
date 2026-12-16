/**
 * Execution modes, `--tools` validation, one-shot prompt framing (with no role
 * persona, file:line citation request, single-line `BLOCKED:` contract and a
 * closing backstop deadline line), cited-path extraction, Claude/OpenCode
 * output parsers, POSIX `timeout` prefixing, and per-harness command & policy
 * builders.
 */
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { codex } from "../shared/agent-harness/codex.ts";
import { harnessNamed } from "../shared/agent-harness/index.ts";
import { opencode } from "../shared/agent-harness/opencode.ts";
import { isMapping } from "../shared/config-layers.ts";
import { swallow } from "../shared/errors.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import type { PassUsage } from "../shared/outbound/provider-cost.ts";
import {
  deadlineLineMs,
  type DeadlineSubject,
} from "../shared/session-deadline.ts";
import { defaultModeForRole, type WorkerMode } from "./types.ts";

/** Canonical read-only tool allowlist for `--mode ro`. */
const RO_TOOLS = ["Read", "Grep", "Glob"] as const;
type RoTool = (typeof RO_TOOLS)[number];

const RO_CANONICAL: ReadonlyMap<string, RoTool> = new Map<string, RoTool>([
  ["read", "Read"],
  ["grep", "Grep"],
  ["glob", "Glob"],
]);

const CLAUDE_MUTATING_TOOLS = [
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "MultiEdit",
  "Agent",
  "Task",
  "WebFetch",
  "WebSearch",
] as const;

const CLAUDE_WRITE_DEFAULT_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
] as const;

const OPENCODE_DENY_IN_RO = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "shell",
  "bash",
  "subagent",
  "task",
  "skill",
  "external_directory",
  "websearch",
  "webfetch",
  "question",
] as const;

const OPENCODE_WRITE_DEFAULT = [
  "read",
  "edit",
  "glob",
  "grep",
  "shell",
  "skill",
  "subagent",
  "external_directory",
] as const;

const OPENCODE_HEADLESS_DENY = ["websearch", "webfetch", "question"] as const;

const OPENCODE_TOOL_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  ["read", "read"],
  ["grep", "grep"],
  ["glob", "glob"],
  ["edit", "edit"],
  ["write", "edit"],
  ["multiedit", "edit"],
  ["notebookedit", "edit"],
  ["patch", "edit"],
  ["apply_patch", "edit"],
  ["bash", "shell"],
  ["shell", "shell"],
  ["skill", "skill"],
  ["task", "subagent"],
  ["agent", "subagent"],
  ["subagent", "subagent"],
]);

const TOOL_TOKEN = /^[A-Za-z][A-Za-z0-9_.:/*()-]*$/;
const MAX_CITED_PATHS = 200;
const KILL_GRACE_SEC = 5;

/**
 * What keeps a `--mode ro` worker read-only on `vendor`: the harness's own
 * read-only sandbox, in which the worker is given a shell whose writes the
 * sandbox refuses, where the harness declares one (`readOnlySandbox`); otherwise
 * the read-only tool allowlist. The clean-tree check runs after the worker on
 * both paths.
 *
 * Only the harness whose command `buildHarnessCommand` runs in such a sandbox
 * counts: a declaration from any other harness would promise its worker a shell
 * that command never starts, so it keeps the allowlist instead.
 */
export function readOnlyBoundary(vendor: string): "sandbox" | "allowlist" {
  return harnessNamed(vendor) === codex &&
    codex.capabilities.readOnlySandbox === true
    ? "sandbox"
    : "allowlist";
}

/** Whether a worker in `mode` on `vendor` is given a shell inside the harness's read-only sandbox. */
export function hasReadOnlyShell(mode: WorkerMode, vendor: string): boolean {
  return mode === "ro" && readOnlyBoundary(vendor) === "sandbox";
}

/** Resolve effective `--mode` for `role` (refusing custom roles with no `--mode`). */
export function resolveWorkerMode(
  role: string,
  explicitMode: WorkerMode | undefined,
): Outcome<WorkerMode, "usage"> {
  if (explicitMode !== undefined) return ok(explicitMode);
  const inferred = defaultModeForRole(role);
  if (inferred !== null) return ok(inferred);
  return failed(
    "usage",
    `custom role '${role}' requires an explicit --mode (ro, patch, or inplace)`,
  );
}

function resolveToolEntry(
  mode: WorkerMode,
  part: string,
): Outcome<{ key: string; name: string }, "usage"> {
  if (!TOOL_TOKEN.test(part))
    return failed("usage", `--tools contains invalid tool name '${part}'`);
  if (mode !== "ro") return ok({ key: part.toLowerCase(), name: part });
  const canonical = RO_CANONICAL.get(part.toLowerCase());
  if (canonical === undefined)
    return failed(
      "usage",
      `--tools '${part}' is not permitted in --mode ro (only read-only tools ${RO_TOOLS.join(", ")} are allowed)`,
    );
  return ok({ key: canonical, name: canonical });
}

/**
 * Parse and validate `--tools <list>` against `mode`.
 * In `--mode ro`, `--tools` may only narrow `{Read, Grep, Glob}`; any mutating
 * or unknown tool is refused pre-spawn.
 */
export function resolveWorkerTools(
  mode: WorkerMode,
  rawTools: string | undefined,
): Outcome<string[] | null, "usage"> {
  if (rawTools === undefined) {
    return ok(mode === "ro" ? [...RO_TOOLS] : null);
  }
  const parts = rawTools.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part === ""))
    return failed(
      "usage",
      `--tools must be a non-empty comma-separated list of tool names (got ${JSON.stringify(rawTools)})`,
    );
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const resolved = resolveToolEntry(mode, part);
    if (!resolved.ok) return resolved;
    if (seen.has(resolved.value.key)) continue;
    seen.add(resolved.value.key);
    deduped.push(resolved.value.name);
  }
  return ok(deduped);
}

export interface WorkerPromptInput {
  mode: WorkerMode;
  tools: readonly string[] | null;
  /** In `--mode ro`, whether the harness's read-only sandbox gives the worker a shell (`readOnlyBoundary`). */
  readOnlyShell: boolean;
  timeoutMs: number;
  startedMs: number;
  briefText: string;
  profile?: string | undefined;
  /** Soft turn budget the harness enforces on this brief; unset or `null` means none. */
  maxTurns?: number | null | undefined;
}

/** The deadline line's words for a worker brief. */
const WORKER_DEADLINE: DeadlineSubject = {
  noun: "worker",
  advice:
    "work as the brief needs, and send what you have before it rather than be cut off mid-step",
};

/** The line that closes the brief, before the deadline line. */
export const WORKER_BRIEF_END = "--- END OF BRIEF ---";

/** The prompt's line stating what the worker's `--mode` lets it do. */
function workerModeRule(
  input: Pick<WorkerPromptInput, "mode" | "tools" | "readOnlyShell">,
): string {
  const allowed =
    input.tools !== null ? ` Allowed tools: ${input.tools.join(", ")}.` : "";
  if (input.mode === "patch")
    return `Mode: isolated patch (--mode patch). Edit files inside this worktree; your diff will be exported as a patch.${allowed}`;
  if (input.mode === "inplace")
    return `Mode: direct edit (--mode inplace). Edit files directly in this working directory.${allowed}`;
  return input.readOnlyShell
    ? "Mode: read-only (--mode ro). Do not edit files. You may run read-only shell commands, such as git log, git blame and rg; a read-only sandbox refuses every write."
    : `Mode: read-only (--mode ro). Do not edit files or run commands. Allowed tools: ${(input.tools ?? RO_TOOLS).join(", ")}.`;
}

/**
 * Build the one-shot worker prompt.
 * Roles are routing keys only: no persona and no role-specific system prompt.
 * The preamble states the contract (one shot, mode limits, cite `file:line`,
 * the single `BLOCKED:` line) and stays the same for every brief of a run;
 * the brief's body follows it. A host profile replaces the default citation
 * guidance, in a section of its own so the `--- BRIEF ---` marker still
 * introduces the caller's task. The deadline line
 * (`shared/session-deadline.ts`) comes last: it carries the brief's start
 * time, so anywhere earlier it would end the prefix several workers of one
 * brief, or one run's preamble, share in a provider's prompt cache. It states
 * the timeout the runner enforces on this brief (`--timeout`, the role's
 * `timeout` or `workers.default_timeout`, as resolved), as a duration and an
 * end time in UTC, as a backstop rather than a budget.
 */
export function buildWorkerPrompt(input: WorkerPromptInput): string {
  const modeRule = workerModeRule(input);
  const deadline = deadlineLineMs(
    input.timeoutMs,
    input.startedMs,
    WORKER_DEADLINE,
  );
  const turnBudget =
    typeof input.maxTurns === "number" &&
    Number.isSafeInteger(input.maxTurns) &&
    input.maxTurns > 0
      ? `This worker runs under a soft turn budget of ${input.maxTurns} agentic turn${input.maxTurns === 1 ? "" : "s"}: wrap up as turns run low and send your structured findings with file:line citations before the turn cap or deadline cuts the session off.`
      : null;
  return [
    "This is a one-shot run: nobody will answer a follow-up.",
    modeRule,
    ...(deadline === null
      ? []
      : ["The deadline this run is held to is stated after the brief."]),
    ...(input.profile === undefined
      ? ["Cite file:line paths for claims about the repository."]
      : []),
    'If the brief is too ambiguous to act on, reply with a single line starting with "BLOCKED: " followed by the question whose answer you need, and nothing else.',
    "",
    ...(input.profile === undefined
      ? []
      : ["--- BRIEF PROFILE ---", "", input.profile, ""]),
    "--- BRIEF ---",
    "",
    input.briefText.trimEnd(),
    "",
    WORKER_BRIEF_END,
    ...(turnBudget === null ? [] : ["", turnBudget]),
    ...(deadline === null ? [] : ["", deadline]),
    "",
  ].join("\n");
}

/**
 * The largest prompt one process argument carries: the Linux per-argument
 * limit, which every platform Jig launches workers on stays under.
 */
export const MAX_PROMPT_BYTES = 128 * 1024 - 1;

/**
 * Why `prompt` cannot be passed as one process argument, or null: a NUL byte
 * cannot be carried in an argument at all, and an argument over the limit
 * fails the launch rather than the worker.
 */
export function promptProblem(prompt: string): string | null {
  if (prompt.includes("\0"))
    return "the rendered prompt holds a NUL byte, which no process argument can carry";
  const bytes = Buffer.byteLength(prompt);
  return bytes > MAX_PROMPT_BYTES
    ? `the rendered prompt is ${bytes} bytes, more than one process argument carries (${MAX_PROMPT_BYTES})`
    : null;
}

const BLOCKED_HEADER =
  /^(?:[*_`\s]*)(?:(?:JIG_WORKER_STATUS|STATUS)\s*:\s*)?BLOCKED\s*:\s*(.*)$/;
const BLOCKED_NO_COLON =
  /^(?:[*_`\s]*)(?:JIG_WORKER_STATUS|STATUS)\s*:\s*BLOCKED\b(.*)$/;

/** Detect whether a worker's response reported `blocked`, returning the question text when matched. */
export function parseBlockedResponse(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const firstIdx = lines.findIndex((line) => line.trim() !== "");
  if (firstIdx < 0) return null;
  const first = lines[firstIdx]?.trim() ?? "";
  const match = BLOCKED_HEADER.exec(first) ?? BLOCKED_NO_COLON.exec(first);
  if (match === null) return null;
  const trailing = (match[1] ?? "").replace(/^[*_`:\s-]+/, "").trim();
  const rest = lines
    .slice(firstIdx + 1)
    .join("\n")
    .trim();
  const combined = [trailing, rest].filter((part) => part !== "").join("\n\n");
  return combined !== "" ? combined : first;
}

const PATH_CITATION_RE =
  /(?:^|[\s(`"'[])((?:\.?\.\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12}|(?:[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})(?=:\d+))(?::(\d+)(?:-\d+)?)?(?=$|[\s)`"',.;:!?\]])/g;

function normalizeCitedPath(raw: string): string | null {
  if (raw === "") return null;
  const candidate = raw.startsWith("./") ? raw.slice(2) : raw;
  if (
    candidate.startsWith("/") ||
    candidate.startsWith("../") ||
    candidate.includes("..")
  )
    return null;
  // Skip version strings like v1.2.3 or decimals like 3.14 without a slash.
  if (!candidate.includes("/") && /^\d+\.\d+/.test(candidate)) return null;
  return candidate;
}

/**
 * Extract cited repository file paths from a worker's answer (`path/to/file.ext`,
 * `path/to/file.ext:line`, `file.ts:12`), stripping line suffixes and excluding
 * URLs. Preserves discovery order, deduplicated and capped at `MAX_CITED_PATHS`.
 */
export function extractCitedPaths(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  // Drop URLs first so host/path fragments inside https://... are never misread as repo paths.
  const withoutUrls = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  for (const match of withoutUrls.matchAll(PATH_CITATION_RE)) {
    const candidate = normalizeCitedPath(match[1] ?? "");
    if (candidate === null || seen.has(candidate)) continue;
    seen.add(candidate);
    found.push(candidate);
    if (found.length >= MAX_CITED_PATHS) break;
  }
  return found;
}

export interface ClaudeJsonParsed {
  result: string;
  isError: boolean;
  subtype: string | null;
  numTurns: number | null;
  usage: PassUsage | null;
  errors: string[];
}

function nonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function parseClaudeUsage(
  raw: Record<string, unknown>,
  costUsd: number | null,
): PassUsage | null {
  if (!isMapping(raw.usage)) return null;
  const input = nonNegNumber(raw.usage.input_tokens);
  const output = nonNegNumber(raw.usage.output_tokens);
  if (input === null || output === null) return null;
  const cacheWrite = nonNegNumber(raw.usage.cache_creation_input_tokens);
  const cacheRead = nonNegNumber(raw.usage.cache_read_input_tokens);
  const tokenSplit =
    cacheWrite !== null && cacheRead !== null
      ? { tokens: { input, cacheWrite, cacheRead, output } }
      : {};
  return {
    inputTokens: input + (cacheWrite ?? 0) + (cacheRead ?? 0),
    outputTokens: output,
    model: typeof raw.model === "string" ? raw.model : null,
    costUsd,
    ...tokenSplit,
  };
}

/** The text blocks of one Claude Code stream-json `assistant` event, or `""`. */
function claudeAssistantText(raw: Record<string, unknown>): string {
  const message = isMapping(raw.message) ? raw.message : null;
  if (message === null || !Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const block of message.content) {
    if (!isMapping(block) || block.type !== "text") continue;
    if (typeof block.text === "string" && block.text.trim() !== "")
      parts.push(block.text);
  }
  return parts.join("");
}

function claudeErrorList(raw: Record<string, unknown>): string[] {
  if (!Array.isArray(raw.errors)) return [];
  return raw.errors.filter(
    (error): error is string => typeof error === "string" && error !== "",
  );
}

function claudeResultParsed(
  event: Record<string, unknown>,
  lastAssistant: string | null,
): ClaudeJsonParsed {
  const result =
    typeof event.result === "string" && event.result !== ""
      ? event.result
      : (lastAssistant ?? "");
  return {
    result,
    isError: event.is_error === true,
    subtype: typeof event.subtype === "string" ? event.subtype : null,
    numTurns: nonNegNumber(event.num_turns),
    usage: parseClaudeUsage(event, nonNegNumber(event.total_cost_usd)),
    errors: claudeErrorList(event),
  };
}

function parseClaudeEvents(
  events: readonly Record<string, unknown>[],
): ClaudeJsonParsed | null {
  let lastResult: Record<string, unknown> | null = null;
  let lastAssistant: string | null = null;
  for (const event of events) {
    if (event.type === "assistant") {
      const text = claudeAssistantText(event);
      if (text !== "") lastAssistant = text;
    } else if (event.type === "result" || event.type === undefined) {
      lastResult = event;
    }
  }
  if (lastResult !== null) return claudeResultParsed(lastResult, lastAssistant);
  if (lastAssistant === null) return null;
  return {
    result: lastAssistant,
    isError: false,
    subtype: null,
    numTurns: null,
    usage: null,
    errors: [],
  };
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isMapping(parsed) ? parsed : null;
  } catch (error) {
    swallow(error, "stdout line did not parse as Claude JSON");
    return null;
  }
}

/** The failure detail a Claude result reports, preferring its `errors` list. */
export function claudeFailureDetail(
  parsed: ClaudeJsonParsed | null,
): string | null {
  if (parsed?.isError !== true) return null;
  const errors = parsed.errors.join("; ");
  return errors !== "" ? errors : parsed.result || parsed.subtype || "error";
}

/** Parse Claude Code `--output-format json` or `stream-json` NDJSON into text, error flag, turns, usage and errors. */
export function parseClaudeJsonOutput(stdout: string): ClaudeJsonParsed | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const whole: unknown = JSON.parse(trimmed);
    if (isMapping(whole)) return parseClaudeEvents([whole]);
  } catch (error) {
    swallow(error, "stdout is not one Claude JSON object; reading events");
  }
  const events: Record<string, unknown>[] = [];
  for (const line of trimmed.split("\n")) {
    const event = parseJsonLine(line);
    if (event !== null) events.push(event);
  }
  return parseClaudeEvents(events);
}

type OpenCodeEvent =
  | { kind: "text"; value: string }
  | { kind: "error"; value: string }
  | { kind: "other" };

export interface OpenCodeParsed {
  text: string;
  errors: string[];
  isError: boolean;
  sawJsonEvent: boolean;
}

function pickString(
  nested: Record<string, unknown> | null,
  top: Record<string, unknown>,
  key: string,
): string | null {
  const inner = nested?.[key];
  if (typeof inner === "string") return inner;
  const outer = top[key];
  return typeof outer === "string" ? outer : null;
}

function parseOpenCodeLine(rawLine: string): OpenCodeEvent | null {
  const line = rawLine.trim();
  if (!line.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    swallow(error, "non-JSON OpenCode output line ignored");
    return null;
  }
  if (!isMapping(parsed) || typeof parsed.type !== "string") return null;
  if (parsed.type === "text") {
    const part = isMapping(parsed.part) ? parsed.part : null;
    const chunk = pickString(part, parsed, "text");
    return chunk !== null ? { kind: "text", value: chunk } : { kind: "other" };
  }
  if (parsed.type === "error") {
    const err = isMapping(parsed.error) ? parsed.error : null;
    const msg =
      pickString(err, parsed, "message") ??
      (typeof parsed.error === "string" ? parsed.error : null) ??
      "OpenCode reported an error";
    return { kind: "error", value: msg };
  }
  return { kind: "other" };
}

/** Parse OpenCode `--format json` NDJSON output preserving both text and error events. */
export function parseOpenCodeOutput(stdout: string): OpenCodeParsed {
  const textParts: string[] = [];
  const errors: string[] = [];
  let sawJsonEvent = false;
  for (const rawLine of stdout.split("\n")) {
    const event = parseOpenCodeLine(rawLine);
    if (event === null) continue;
    sawJsonEvent = true;
    if (event.kind === "text") textParts.push(event.value);
    else if (event.kind === "error") errors.push(event.value);
  }
  const text =
    textParts.length > 0
      ? textParts.join("")
      : errors.length > 0
        ? errors.join("\n")
        : sawJsonEvent
          ? ""
          : stdout;
  return { text, errors, isError: errors.length > 0, sawJsonEvent };
}

/** Extract clean Markdown text from OpenCode `--format json` NDJSON output (falling back to raw stdout when non-JSON). */
export function extractOpenCodeText(stdout: string): string {
  return parseOpenCodeOutput(stdout).text;
}

export interface HarnessCommandInput {
  vendor: string;
  mode: WorkerMode;
  tools: readonly string[] | null;
  model: string | null;
  effort: string | null;
  maxTurns?: number | null;
  title: string;
  prompt: string;
  /**
   * The worker's own environment, before the child's preparation. In
   * `--mode ro` on Codex its core variables are the shell's, and only those
   * (`codexRoShellEnv`). Defaults to this process's.
   */
  baseEnv?: Record<string, string | undefined>;
  /**
   * The names the machine withholds from the worker's environment
   * (`withheldNames`), whatever the letter case. A core variable among them
   * is not the shell's either: its value never reaches the command line,
   * and its name stays out of the whitelist.
   */
  withheld?: readonly string[];
}

export interface HarnessCommandSpec {
  argv: string[];
  stdin?: string;
}

function openCodeModelFlag(
  model: string | null,
  effort: string | null,
): string[] {
  if (model === null) return [];
  if (effort === null) return ["-m", model];
  const base = model.split("#")[0] ?? model;
  return ["-m", `${base}#${effort}`];
}

function buildClaudeToolFlags(
  mode: WorkerMode,
  tools: readonly string[] | null,
): string[] {
  if (mode === "ro") {
    // Positive allowlist (`--tools`) ensures tools added in future CLI versions
    // stay absent; `--allowedTools` pre-approves them; `--disallowedTools`
    // provides a second explicit lock.
    const allowed = tools ?? [...RO_TOOLS];
    const disallowed = [
      ...CLAUDE_MUTATING_TOOLS,
      ...RO_TOOLS.filter((tool) => !allowed.includes(tool)),
    ];
    return [
      "--permission-mode",
      "dontAsk",
      "--tools",
      allowed.join(","),
      "--allowedTools",
      allowed.join(","),
      "--disallowedTools",
      disallowed.join(","),
    ];
  }
  if (tools !== null) {
    return [
      "--permission-mode",
      "dontAsk",
      "--tools",
      tools.join(","),
      "--allowedTools",
      tools.join(","),
    ];
  }
  return [
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    CLAUDE_WRITE_DEFAULT_TOOLS.join(","),
  ];
}

function buildClaudeCommand(input: HarnessCommandInput): HarnessCommandSpec {
  const argv = [claudeCode.program, "-p"];
  if (input.model !== null) argv.push("--model", input.model);
  if (input.effort !== null) argv.push("--effort", input.effort);
  if (
    claudeCode.capabilities.turnCap &&
    typeof input.maxTurns === "number" &&
    Number.isSafeInteger(input.maxTurns) &&
    input.maxTurns > 0
  )
    argv.push("--max-turns", String(input.maxTurns));
  argv.push(
    ...buildClaudeToolFlags(input.mode, input.tools),
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources",
    "",
  );
  return { argv, stdin: input.prompt };
}

/**
 * Codex's core variables, the ones `shell_environment_policy.inherit="core"`
 * keeps on this platform: `HOME`, `PATH`, the user's and temporary
 * directory's names, and the shell's locale, plus on Windows the variables
 * its sandbox keeps.
 */
const CODEX_CORE_VARIABLES: readonly string[] =
  process.platform === "win32"
    ? [
        "ALLUSERSPROFILE",
        "APPDATA",
        "COMMONPROGRAMFILES",
        "COMMONPROGRAMFILES(X86)",
        "COMPUTERNAME",
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "NUMBER_OF_PROCESSORS",
        "OS",
        "PATH",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PUBLIC",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERDOMAIN",
        "USERNAME",
        "USERPROFILE",
        "WINDIR",
      ]
    : [
        "HOME",
        "LANG",
        "LOGNAME",
        "PATH",
        "SHELL",
        "USER",
        "TMPDIR",
        "TMP",
        "TEMP",
      ];

/**
 * In `--mode ro` the worker's shell gets the core variables the worker
 * itself holds and the launch does not withhold, and no other.
 *
 * `inherit="core"` alone does not keep the account configuration out: Codex
 * applies that configuration's own `shell_environment_policy.set` after the
 * inherited set, so a value a host sets there would reach the shell.
 * `include_only` is a whitelist over everything the policy would pass, but it
 * keeps only the names it lists, and the account configuration can set one of
 * them (`HOME`, `PATH`) before it. Each kept name is therefore also set from
 * the worker's own environment on the command line, which Codex applies after
 * the account configuration and before the whitelist, so the shell gets the
 * worker's values. A core variable the worker does not hold, or one the
 * machine withholds as a credential-only name, is left out of both, so a value
 * the account configuration sets for it is refused and a withheld value never
 * reaches the command line.
 */
function codexRoShellEnv(
  workerEnv: Record<string, string | undefined>,
  withheld: readonly string[],
): string[] {
  const hidden = new Set(withheld.map((name) => name.toUpperCase()));
  const kept = CODEX_CORE_VARIABLES.flatMap((name) => {
    if (hidden.has(name.toUpperCase())) return [];
    const value = workerEnv[name];
    return value === undefined ? [] : [{ name, value }];
  });
  return [
    'shell_environment_policy.inherit="core"',
    `shell_environment_policy.include_only=[${kept.map(({ name }) => JSON.stringify(name)).join(", ")}]`,
    ...kept.map(
      ({ name, value }) =>
        `shell_environment_policy.set.${name}=${JSON.stringify(value)}`,
    ),
  ];
}

function buildCodexCommand(input: HarnessCommandInput): HarnessCommandSpec {
  // Never pass `--dangerously-bypass-approvals-and-sandbox` in `--mode ro`:
  // the read-only sandbox is what lets the worker have a shell there.
  // Also disable ambient MCP servers in `--mode ro` so subscription config cannot mutate state.
  const argv = [
    codex.program,
    "exec",
    "--sandbox",
    input.mode === "ro" ? "read-only" : "workspace-write",
  ];
  if (input.mode === "ro")
    argv.push(
      "-c",
      "mcp_servers={}",
      ...codexRoShellEnv(
        input.baseEnv ?? process.env,
        input.withheld ?? [],
      ).flatMap((setting) => ["-c", setting]),
    );
  if (input.model !== null) argv.push("-m", input.model);
  if (input.effort !== null)
    argv.push("-c", `model_reasoning_effort="${input.effort}"`);
  argv.push("-");
  return { argv, stdin: input.prompt };
}

function buildOpenCodeCommand(input: HarnessCommandInput): HarnessCommandSpec {
  const safeTitle = input.title.startsWith("-")
    ? `jig: ${input.title}`
    : input.title;
  return {
    argv: [
      opencode.program,
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--title",
      safeTitle.slice(0, 80),
      ...openCodeModelFlag(input.model, input.effort),
      "--auto",
      input.prompt,
    ],
  };
}

/**
 * The harness whose worker command a launch on `vendor` starts: Claude
 * Code's or Codex's own, and OpenCode's for every other name, which is the
 * fallback `buildHarnessCommand` runs for a harness Jig builds no command
 * for.
 */
function workerCommandHarness(
  vendor: string,
): typeof claudeCode | typeof codex | typeof opencode {
  if (vendor === claudeCode.name) return claudeCode;
  if (vendor === codex.name) return codex;
  return opencode;
}

/**
 * Build the harness CLI argv (and optional stdin payload) enforcing `--mode`
 * and `--tools` restrictions. Designed as a per-harness adapter boundary so
 * harness-specific capabilities can extend cleanly without callers naming vendors.
 */
export function buildHarnessCommand(
  input: HarnessCommandInput,
): HarnessCommandSpec {
  const harness = workerCommandHarness(input.vendor);
  if (harness === claudeCode) return buildClaudeCommand(input);
  if (harness === codex) return buildCodexCommand(input);
  return buildOpenCodeCommand(input);
}

/**
 * POSIX `timeout -k` safety prefix set slightly past this process's own timeout
 * + kill grace when the POSIX `timeout` utility is available. Platforms without
 * that utility still use the process group's own timers and signal handlers.
 */
export function deadlinePrefix(timeoutMs: number): string[] {
  if (process.platform === "win32") return [];
  const timeout = Bun.which("timeout");
  if (!timeout) return [];
  const seconds = Math.ceil(timeoutMs / 1000) + KILL_GRACE_SEC + 5;
  return [timeout, "-k", String(KILL_GRACE_SEC), String(seconds)];
}

/** Map canonical/user tool names to OpenCode V2 permission action names. */
function openCodeAllowedActions(
  mode: WorkerMode,
  tools: readonly string[] | null,
): string[] {
  if (mode === "ro") {
    const allowed = tools ?? [...RO_TOOLS];
    return [
      ...new Set(
        allowed
          .map((tool) => OPENCODE_TOOL_MAP.get(tool.toLowerCase()))
          .filter((action): action is string => action !== undefined),
      ),
    ];
  }
  if (tools === null) return [...OPENCODE_WRITE_DEFAULT];
  return [
    ...new Set(
      tools.map(
        (tool) =>
          OPENCODE_TOOL_MAP.get(tool.toLowerCase()) ?? tool.toLowerCase(),
      ),
    ),
  ];
}

/**
 * Build OpenCode 2.x global `policies` (`$XDG_CONFIG_HOME/opencode/opencode.json`)
 * and inline settings (`OPENCODE_CONFIG_CONTENT`) enforcing `--mode` and `--tools`.
 */
export function buildOpenCodePolicy(input: {
  provider: string;
  baseUrl: string | null;
  mode: WorkerMode;
  tools: readonly string[] | null;
}): { globalPolicyJson: string; inlineConfigJson: string } {
  const allowedActions = openCodeAllowedActions(input.mode, input.tools);
  const deniedToolActions =
    input.mode === "ro"
      ? [
          ...OPENCODE_DENY_IN_RO,
          ...(["read", "grep", "glob"] as const).filter(
            (action) => !allowedActions.includes(action),
          ),
        ]
      : [...OPENCODE_HEADLESS_DENY];

  const toolPolicies = [...new Set(deniedToolActions)].map((action) => ({
    action: "tool.use",
    resource: `${action}:*`,
    effect: "deny",
  }));

  const globalDoc = {
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: input.provider, effect: "allow" },
      { action: "plugin.use", resource: "*", effect: "deny" },
      ...toolPolicies,
    ],
  };

  const envReadRules: Array<{
    action: string;
    resource: string;
    effect: "allow" | "deny";
  }> = allowedActions.includes("read")
    ? [
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "read", resource: "*.env.*", effect: "deny" },
        { action: "read", resource: "*.env.example", effect: "allow" },
      ]
    : [];

  const permissions: Array<{
    action: string;
    resource: string;
    effect: "allow" | "deny";
  }> = [
    { action: "*", resource: "*", effect: "deny" },
    ...allowedActions.map((action) => ({
      action,
      resource: "*",
      effect: "allow" as const,
    })),
    ...envReadRules,
    ...[...new Set(deniedToolActions)].map((action) => ({
      action,
      resource: "*",
      effect: "deny" as const,
    })),
  ];

  const inlineDoc = {
    providers: {
      [input.provider]: {
        settings: input.baseUrl === null ? {} : { baseURL: input.baseUrl },
      },
    },
    share: "disabled",
    update: "disable",
    websearch: false,
    permissions,
    policies: toolPolicies,
  };

  return {
    globalPolicyJson: `${JSON.stringify(globalDoc, null, 2)}\n`,
    inlineConfigJson: JSON.stringify(inlineDoc),
  };
}

/**
 * The OpenCode policy a worker launch on `vendor` gets, or `null` where the
 * command it starts is not OpenCode's: Claude Code and Codex keep their
 * worker to `--mode` on their own command line, where OpenCode's carries it
 * only in this policy. A harness Jig builds no command for starts OpenCode's
 * command (`workerCommandHarness`), so its worker gets this policy too.
 */
export function openCodePolicyFor(
  vendor: string,
  input: {
    provider: string;
    baseUrl: string | null;
    mode: WorkerMode;
    tools: readonly string[] | null;
  },
): { globalPolicyJson: string; inlineConfigJson: string } | null {
  return workerCommandHarness(vendor) === opencode
    ? buildOpenCodePolicy(input)
    : null;
}
