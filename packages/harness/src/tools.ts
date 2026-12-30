// Scope: the agent tools the harness starts: for each, the arguments of a
// work order and of a skill, the variables that carry its own account, which
// models it runs, whether managed work may start it, and how it reports the
// tokens it used.
// A tool is added here and by its name in the protocol, and nowhere else.
import { TOOL_IDS, type ToolId } from "@jig/protocol/agent-tools";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  GATEWAY_CERTIFICATE,
  ANTIGRAVITY_HOSTS_ENV,
  antigravityUsage,
  isAntigravityOrchestrator,
} from "./antigravity.ts";
import {
  type ClaudeAccountRefusal,
  claudeAccountRefusal,
} from "./claude-refusal.ts";
import { MODEL_PORT } from "./model-gateway.ts";
import { codexExecEffort } from "../../../plugin/shared/agent-harness/codex-effort.ts";
import {
  OPENCODE_CONFIG_DIR,
  OPENCODE_MODEL_RE,
  opencodeModelArg,
  opencodeUsage,
} from "./opencode.ts";
import { type Parsed, parseJson, whole, type Fields, fields } from "./shape.ts";

/** What one model used, as the tool reported it. */
export interface ModelUsage {
  readonly provider?: string | undefined;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  readonly reasoning?: number | undefined;
}

/** A work order's launch: what the tool runs on and where it may write. */
interface OrderLaunch {
  readonly model: string;
  readonly effort: "low" | "medium" | "high" | "max" | undefined;
  readonly workspace: string;
  readonly outputDir: string;
  readonly pluginRoot: string;
  readonly prompt?: string | undefined;
  readonly guidance?: string | undefined;
  readonly settingsFile?: string | undefined;
  readonly timeoutSeconds?: number | undefined;
  /** The managed client's version, for a tool whose command line depends on it; none keeps the spelling every supported version takes. */
  readonly clientVersion?: string | undefined;
}

/** A skill's launch, with the person at the terminal or without. */
interface SkillLaunch {
  readonly skill: string;
  readonly args: readonly string[];
  readonly pluginRoot: string;
  readonly interactive: boolean;
}

/**
 * How managed work runs on a tool in this release: in the isolation the
 * harness builds and checks at each start, on the host as it is for a tool
 * that confines itself, or not at all.
 */
type Managed =
  | {
      readonly on: "isolation";
      /** The variables of `account` that sign the tool in, one of them needed; none when the harness adds the sign-in outside. */
      readonly signIn: readonly string[];
      /** Programs the tool starts and cannot work without, in its program's own directory. */
      readonly helpers?: readonly string[];
      /** Settings every run gets as variables. */
      readonly settings: Readonly<Record<string, string>>;
    }
  | { readonly on: "the host" }
  | { readonly on: "nothing"; readonly reason: string };

interface Tool {
  readonly provider: string;
  /** The whole name of a model this tool runs. */
  readonly models: RegExp;
  /** The variables that carry the tool's own account, and nothing of a forge or tracker. */
  readonly account: readonly string[];
  readonly managed: Managed;
  /** Whether the prompt is passed on standard input (default true) or as a CLI flag. */
  readonly promptOnStdin?: boolean | undefined;
  /** How the tool takes extra system guidance, or false when it cannot. */
  readonly guidance: "append-system-prompt" | "developer-instructions" | false;
  readonly order: (launch: OrderLaunch) => readonly string[];
  /** A person's own run of a skill from the plugin at `pluginRoot`; absent when the tool cannot be held to that plugin. */
  readonly skill?: (launch: SkillLaunch) => readonly string[];
  /** The settings files that can give a skill's run variables of their own, for work in `dirs`, which hold each linked worktree's main one too. */
  readonly settings?: (
    dirs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => readonly string[];
  /** What the model's account did to a run that left no result, where the tool's output says it. */
  readonly refusedWith?: (
    stdout: string,
    nowMs: number,
  ) => ClaudeAccountRefusal | undefined;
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

/** The most turns one managed Claude Code order takes; its deadline ends it too. */
const MOST_TURNS = 200;

/**
 * What a managed Claude Code order may use, and so all it is offered: each
 * tool's description is part of every request, and one that would be refused
 * is only read.
 */
const CLAUDE_TOOLS =
  "Bash,Edit,Glob,Grep,NotebookEdit,Read,Skill,Task,TodoWrite,Write";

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

/** The model as Codex is told of it: the address inside the isolation, which asks for no sign-in. */
const CODEX_PROVIDER = `model_providers.jig={name="jig",base_url="http://127.0.0.1:${MODEL_PORT}",wire_api="responses"}`;

const TABLE = {
  "claude-code": {
    provider: "anthropic",
    models: /^claude-[a-z0-9.-]{1,64}$/,
    // Not the person's configuration directory: it holds their sessions and
    // the sign-ins of other services.
    account: [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
    ],
    managed: {
      on: "isolation",
      signIn: [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
      ],
      settings: {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        // An order follows the Jig plugin's procedure, and not a skill that
        // Claude Code brings along.
        CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
        // For a subscription Claude Code asks for an hour, which costs more
        // to write and pays only in a session with long waits. An order
        // takes minutes.
        CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
        // The gateway answers for the model's host itself (held-hosts.ts).
        NODE_EXTRA_CA_CERTS: GATEWAY_CERTIFICATE,
      },
    },
    guidance: "append-system-prompt",
    // No settings file and no MCP server of the host or the checkout applies:
    // either could bring a hook or a connector that writes.
    order: (launch) => [
      "-p",
      // Each answer with its usage as it ends, for a run that is stopped.
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--model",
      launch.model,
      ...(launch.effort === undefined ? [] : ["--effort", launch.effort]),
      "--max-turns",
      String(MOST_TURNS),
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--permission-mode",
      "dontAsk",
      ...(launch.guidance === undefined
        ? []
        : ["--append-system-prompt", launch.guidance]),
      "--tools",
      CLAUDE_TOOLS,
      "--allowed-tools",
      CLAUDE_TOOLS,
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
    refusedWith: claudeAccountRefusal,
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
    // Nothing: the harness adds the sign-in outside (codex-gateway.ts). A
    // ChatGPT account opens more than its model, so the agent never has it.
    account: [],
    managed: {
      on: "isolation",
      signIn: [],
      // Codex starts its commands through the first, and without it ends as
      // if all went well.
      helpers: ["codex-code-mode-host", "codex-exec-server"],
      settings: {},
    },
    guidance: "developer-instructions",
    // No `skill`: Codex takes no plugin folder for one run, so it could
    // follow another installed copy of the skill, or none.
    // No configuration and no rule of the host applies. Codex reads a
    // checkout's own configuration only when the host's says it is trusted,
    // so without the host's the checkout's does not apply either. An MCP
    // table given with `-c` would be added to theirs and remove nothing.
    // The checkout's instructions and skills are left out too: of a pull
    // request's head they are not the repository owner's word, and the prompt
    // says which to read. Codex's own sandbox needs a namespace inside the isolation, which
    // allows none, so the isolation is the boundary and that sandbox is off.
    order: (launch) => [
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      // A release that no longer knows one of the settings below must not run
      // without it.
      "--strict-config",
      "--dangerously-bypass-approvals-and-sandbox",
      ...["--disable", "apps", "--disable", "plugins"],
      ...["-c", "project_doc_max_bytes=0"],
      ...["-c", "skills.include_instructions=false"],
      ...["-c", 'web_search="disabled"'],
      ...["-c", 'model_provider="jig"', "-c", CODEX_PROVIDER],
      ...(launch.guidance === undefined
        ? []
        : ["-c", `developer_instructions=${JSON.stringify(launch.guidance)}`]),
      "--cd",
      launch.workspace,
      "--add-dir",
      launch.outputDir,
      "-m",
      launch.model,
      ...(launch.effort === undefined
        ? []
        : codexExecEffort(
            launch.effort === "max" ? "xhigh" : launch.effort,
            launch.clientVersion,
          )),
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
        if (one === undefined) return undefined;
        // Codex counts what it read from the cache as input too.
        const input = Math.max(0, one.input - (one.cacheRead ?? 0));
        return [{ ...one, input }];
      }),
  },
  antigravity: {
    provider: "google-antigravity",
    models: /^gemini-[a-z0-9.-]{1,64}$/,
    // No sign-in: the native client reads its own from the home the harness
    // gives it (antigravity.ts), and no API key or gateway route applies.
    account: [ANTIGRAVITY_HOSTS_ENV],
    managed: {
      on: "isolation",
      signIn: [],
      settings: { AGY_CA_CERT: GATEWAY_CERTIFICATE },
    },
    promptOnStdin: false,
    guidance: false,
    // Its own terminal sandbox needs a namespace inside the isolation, which
    // allows none, so the isolation is the boundary, as for Codex.
    order: (launch) => [
      "--output-format",
      "json",
      "--no-server",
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
  opencode: {
    guidance: false,
    provider: "opencode",
    models: OPENCODE_MODEL_RE,
    // Nothing: the harness reads the key file outside and adds the key in
    // opencode-gateway.ts, so the isolated agent sees neither the file nor the key.
    account: [],
    managed: {
      on: "isolation",
      signIn: [],
      settings: {
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
        // The checkout's own opencode.json and .opencode would start its MCP servers.
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        XDG_CONFIG_HOME: OPENCODE_CONFIG_DIR,
        // The gateway answers for the hosts it tunnels to itself (held-hosts.ts).
        NODE_EXTRA_CA_CERTS: GATEWAY_CERTIFICATE,
      },
    },
    order: (launch) => [
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--title",
      "jig work order",
      "-m",
      opencodeModelArg(launch.model, launch.effort),
      "--auto",
    ],
    usage: opencodeUsage,
  },
} satisfies Readonly<Record<ToolId, Tool>>;

export { TOOL_IDS, type ToolId };

export const TOOLS: Readonly<Record<ToolId, Tool>> = TABLE;

/** A tool's arguments for an order. A tool that takes guidance gets the text
 * the dispatcher handed the harness in `JIG_BRIEF_GUIDANCE`, unless blank. */
export function orderArgs(
  id: ToolId,
  launch: Omit<OrderLaunch, "guidance">,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const spec = TOOLS[id];
  const guidance = spec.guidance ? env.JIG_BRIEF_GUIDANCE : undefined;
  return spec.order({
    ...launch,
    ...(guidance === undefined || guidance.trim() === "" ? {} : { guidance }),
  });
}

/** What a tool that runs isolated is given there, or undefined for a tool that does not. */
export function isolatedTool(id: ToolId) {
  const { managed } = TOOLS[id];
  return managed.on === "isolation" ? managed : undefined;
}

/** A provider's model name when `claude-code` targets a custom `ANTHROPIC_BASE_URL`. */
const CUSTOM_CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** The tool that runs `model`. Without a custom Anthropic-compatible endpoint,
 * `model` alone picks the tool. With `ANTHROPIC_BASE_URL` and
 * `ANTHROPIC_AUTH_TOKEN` set (and no conflicting tool sign-in), `claude-code`
 * runs the provider's model name. */
export function toolFor(
  model: string,
  env?: Readonly<Record<string, string | undefined>>,
): ToolId | undefined {
  if (env?.ANTHROPIC_BASE_URL && env?.ANTHROPIC_AUTH_TOKEN) {
    if (
      env.CLAUDE_CODE_OAUTH_TOKEN ||
      env.JIG_OPENCODE_BASE_URL ||
      env.JIG_OPENCODE_KEY_FILE ||
      env.JIG_ANTIGRAVITY_HOME
    )
      return undefined;
    return CUSTOM_CLAUDE_MODEL.test(model) ? "claude-code" : undefined;
  }
  return TOOL_IDS.find((id) => TOOLS[id].models.test(model));
}
