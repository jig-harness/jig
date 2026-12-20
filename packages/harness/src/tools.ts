// Scope: the agent tools the harness starts: for each, the arguments of a
// work order and of a skill, the variables that carry its own account, which
// models it runs, whether managed work may start it, and how it reports the
// tokens it used.
// A tool is added here and nowhere else.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_PROFILE_ENV,
  antigravityUsage,
  isAntigravityOrchestrator,
} from "./antigravity.ts";
import { type Parsed, parseJson, whole, type Fields, fields } from "./shape.ts";

/** What one model used, as the tool reported it. */
interface ModelUsage {
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
}

/** A work order's launch: what the tool runs on and where it may write. */
interface OrderLaunch {
  readonly model: string;
  readonly effort: "low" | "medium" | "high" | "max" | undefined;
  readonly workspace: string;
  readonly outputDir: string;
  readonly pluginRoot: string;
  readonly prompt?: string | undefined;
  readonly settingsFile?: string | undefined;
  readonly timeoutSeconds?: number | undefined;
}

/** A skill's launch, with the person at the terminal or without. */
interface SkillLaunch {
  readonly skill: string;
  readonly args: readonly string[];
  readonly pluginRoot: string;
  readonly interactive: boolean;
}

interface Tool {
  readonly provider: string;
  /** The whole name of a model this tool runs. */
  readonly models: RegExp;
  /** The variables that carry the tool's own account, and nothing of a forge or tracker. */
  readonly account: readonly string[];
  /** Whether managed work may be started on this tool in this release. */
  readonly managed: boolean;
  /** Whether the prompt is passed on standard input (default true) or as a CLI flag. */
  readonly promptOnStdin?: boolean | undefined;
  /** Restrict managed orders to read-only proposals without code patches or workspace edits. */
  readonly readOnly?: boolean | undefined;
  readonly order: (launch: OrderLaunch) => readonly string[];
  /** A person's own run of a skill from the plugin at `pluginRoot`; absent when the tool cannot be held to that plugin. */
  readonly skill?: (launch: SkillLaunch) => readonly string[];
  /** The settings files that can give a skill's run variables of their own, for work in `dirs`, which hold each linked worktree's main one too. */
  readonly settings?: (
    dirs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => readonly string[];
  /** The tokens used, read from the tool's output; undefined when it says none. */
  readonly usage: (
    stdout: string,
    model: string,
  ) => readonly ModelUsage[] | undefined;
}

const tokens = whole(0);
const held = <T>(parsed: Parsed<T>): T | undefined =>
  parsed.ok ? parsed.value : undefined;

/** Token counts under the names one tool gives them. */
function counts(
  value: unknown,
  model: string,
  names: {
    input: string;
    output: string;
    cacheRead: string;
    cacheWrite?: string;
  },
): ModelUsage | undefined {
  const usage = held(fields(value, "usage"));
  const input = held(tokens(usage?.[names.input], "input"));
  const output = held(tokens(usage?.[names.output], "output"));
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = held(tokens(usage?.[names.cacheRead], "cache"));
  const cacheWrite =
    names.cacheWrite === undefined
      ? undefined
      : held(tokens(usage?.[names.cacheWrite], "cache"));
  return { model, input, output, cacheRead, cacheWrite };
}

/** The last JSON object on a line of its own for which `pick` gives a value. */
function lastLine<T>(
  stdout: string,
  pick: (line: Fields) => T | undefined,
): T | undefined {
  for (const line of stdout.trimEnd().split("\n").reverse()) {
    const value = held(parseJson(line, fields, "line"));
    const picked = value === undefined ? undefined : pick(value);
    if (picked !== undefined) return picked;
  }
  return undefined;
}

/** Every model of a `modelUsage` table, or undefined when one entry is not readable. */
function perModel(table: unknown): readonly ModelUsage[] | undefined {
  const entries = Object.entries(held(fields(table, "models")) ?? {});
  const read = entries.flatMap(([model, usage]) => {
    const one = counts(usage, model, {
      input: "inputTokens",
      output: "outputTokens",
      cacheRead: "cacheReadInputTokens",
      cacheWrite: "cacheCreationInputTokens",
    });
    return one === undefined ? [] : [one];
  });
  return read.length > 0 && read.length === entries.length ? read : undefined;
}

/** The person's own files Claude Code takes variables from, the older name of its state file included. */
function claudeFiles(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const home = env.HOME || homedir();
  const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  return [
    join(dir, "settings.json"),
    join(dir, ".config.json"),
    join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"),
  ];
}

const TABLE = {
  "claude-code": {
    provider: "anthropic",
    models: /^claude-[a-z0-9.-]{1,64}$/,
    account: [
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
    ],
    // Managed Claude Code orders stay unavailable until the real CLI's
    // settings and hook boundary is verified in isolation.
    managed: false,
    // No settings file and no MCP server of the host or the checkout applies:
    // either could bring a hook or a connector that writes.
    order: (launch) => [
      "-p",
      "--output-format",
      "json",
      "--model",
      launch.model,
      ...(launch.effort === undefined ? [] : ["--effort", launch.effort]),
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--permission-mode",
      "dontAsk",
      "--allowed-tools",
      "Bash,Edit,Glob,Grep,NotebookEdit,Read,Skill,Task,TodoWrite,Write",
      "--plugin-dir",
      launch.pluginRoot,
      "--add-dir",
      launch.outputDir,
    ],
    skill: ({ skill, args, pluginRoot, interactive }) => [
      ...(interactive ? [] : ["-p"]),
      "--plugin-dir",
      pluginRoot,
      [`/${skill}`, ...args].join(" "),
    ],
    settings: (dirs, env) => [
      ...claudeFiles(env),
      ...dirs.flatMap((dir) => [
        join(dir, ".claude", "settings.json"),
        join(dir, ".claude", "settings.local.json"),
      ]),
    ],
    usage: (stdout, model) =>
      lastLine(stdout, (line) => {
        if (line.type !== "result") return undefined;
        const whole = counts(line.usage, model, {
          input: "input_tokens",
          output: "output_tokens",
          cacheRead: "cache_read_input_tokens",
          cacheWrite: "cache_creation_input_tokens",
        });
        return (
          perModel(line.modelUsage) ??
          (whole === undefined ? undefined : [whole])
        );
      }),
  },
  codex: {
    provider: "openai",
    models: /^(?:gpt-|o[0-9]|codex-)[a-z0-9.-]{0,64}$/,
    account: [
      "CODEX_HOME",
      "CODEX_API_KEY",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
    ],
    managed: true,
    // No `skill`: Codex takes no plugin folder for one run, so it could
    // follow another installed copy of the skill, or none.
    // No configuration and no rule of the host applies. Codex reads a
    // checkout's own configuration only when the host's says it is trusted,
    // so without the host's the checkout's does not apply either. An MCP
    // table given with `-c` would be added to theirs and remove nothing.
    order: (launch) => [
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "workspace-write",
      "--cd",
      launch.workspace,
      "--add-dir",
      launch.outputDir,
      "-m",
      launch.model,
      ...(launch.effort === undefined
        ? []
        : [
            "-c",
            `model_reasoning_effort="${launch.effort === "max" ? "xhigh" : launch.effort}"`,
          ]),
      "-",
    ],
    usage: (stdout, model) =>
      lastLine(stdout, (line) => {
        if (line.type !== "turn.completed") return undefined;
        const one = counts(line.usage, model, {
          input: "input_tokens",
          output: "output_tokens",
          cacheRead: "cached_input_tokens",
        });
        return one === undefined ? undefined : [one];
      }),
  },
  antigravity: {
    provider: "google-antigravity",
    models: /^gemini-[a-z0-9.-]{1,64}$/,
    // Only the named user's isolated profile path is carried; API keys and
    // gateway/ADC variables stay excluded so billing routes never cross.
    account: [ANTIGRAVITY_PROFILE_ENV],
    managed: true,
    promptOnStdin: false,
    readOnly: true,
    order: (launch) => [
      "--output-format",
      "json",
      "--no-server",
      "--sandbox",
      "--disable-slash-commands",
      ...(launch.settingsFile === undefined
        ? []
        : ["--settings", launch.settingsFile]),
      ...(launch.timeoutSeconds === undefined
        ? []
        : ["--print-timeout", `${Math.max(1, launch.timeoutSeconds)}s`]),
      "--model",
      launch.model,
      ...(launch.effort === undefined || isAntigravityOrchestrator(launch.model)
        ? []
        : ["--effort", launch.effort]),
      "--add-dir",
      launch.outputDir,
      ...((launch.prompt ?? "").startsWith("-")
        ? [`-p=${launch.prompt ?? ""}`]
        : ["-p", launch.prompt ?? ""]),
    ],
    usage: antigravityUsage,
  },
} satisfies Readonly<Record<string, Tool>>;

export type ToolId = keyof typeof TABLE;

export const TOOLS: Readonly<Record<ToolId, Tool>> = TABLE;
export const TOOL_IDS = Object.keys(TABLE) as readonly ToolId[];

/** The tool that runs `model`. */
export const toolFor = (model: string): ToolId | undefined =>
  TOOL_IDS.find((id) => TOOLS[id].models.test(model));
