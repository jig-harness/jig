/**
 * Refuse direct pushes and merges from an unattended drive pass. Shell text
 * that cannot be read before it runs is refused rather than passed.
 */

import { EXPANDED, expandingHereDocText } from "./drive-pass-quoting.ts";
import { isRecord } from "./guards.ts";

import {
  type CommandInput,
  DEPTH_LIMIT_REFUSAL,
  type HereDocRecord,
  MAX_SHELL_DEPTH,
  walkShellCommands,
} from "./drive-pass-shell.ts";

export const PASS_GUARD_ENV = "JIG_DRIVE_PASS_GUARD";

/** Return the shell command carried by Claude Code or Codex's hook payload. */
export function commandFromPayload(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  for (const candidate of [payload.tool_input, payload.input]) {
    if (!isRecord(candidate)) continue;
    const command = candidate.command;
    if (typeof command === "string") return command;
  }
  return null;
}

const SHELL_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "mksh",
]);

const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir"]);
const SUDO_OPTIONS_WITH_VALUE = new Set([
  "-u",
  "-g",
  "-h",
  "-p",
  "-r",
  "-t",
  "-C",
  "-D",
  "-R",
  "-T",
  "-U",
  "--user",
  "--group",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--close-from",
  "--chdir",
  "--chroot",
  "--command-timeout",
  "--other-user",
]);
const BUN_OPTIONS_WITH_VALUE = new Set([
  "--cwd",
  "-c",
  "--config",
  "--env-file",
  "-r",
  "--preload",
]);
const SHELL_LONG_OPTIONS_WITH_VALUE = new Set(["--rcfile", "--init-file"]);
const FORGE_OPTIONS_WITH_VALUE = new Set(["-R", "--repo", "--hostname"]);

interface PrefixRule {
  optionsWithValue: Set<string>;
  allowAssignments: boolean;
  skipPositionals: number;
}

const PREFIX_RULES: Record<string, PrefixRule> = {
  sudo: {
    optionsWithValue: SUDO_OPTIONS_WITH_VALUE,
    allowAssignments: true,
    skipPositionals: 0,
  },
  exec: {
    optionsWithValue: new Set(["-a"]),
    allowAssignments: false,
    skipPositionals: 0,
  },
  nohup: {
    optionsWithValue: new Set(),
    allowAssignments: false,
    skipPositionals: 0,
  },
  time: {
    optionsWithValue: new Set(["-f", "--format", "-o", "--output"]),
    allowAssignments: false,
    skipPositionals: 0,
  },
  nice: {
    optionsWithValue: new Set(["-n", "--adjustment"]),
    allowAssignments: false,
    skipPositionals: 0,
  },
  timeout: {
    optionsWithValue: new Set(["-k", "--kill-after", "-s", "--signal"]),
    allowAssignments: false,
    skipPositionals: 1,
  },
};

function programName(path: string): string {
  return (path.split(/[\\/]/).at(-1) ?? "")
    .toLowerCase()
    .replace(/\.(?:exe|cmd)$/, "");
}

function readEnvQuoted(
  payload: string,
  start: number,
  quote: string,
): { text: string; next: number } {
  let text = "";
  let index = start + 1;
  while (index < payload.length && payload[index] !== quote) {
    if (quote === '"' && payload[index] === "\\" && index + 1 < payload.length)
      index++;
    text += payload[index++] ?? "";
  }
  return { text, next: payload[index] === quote ? index + 1 : index };
}

function readEnvWord(
  payload: string,
  start: number,
): { word: string; next: number } {
  let word = "";
  let index = start;
  while (index < payload.length && !/\s/.test(payload[index] ?? "")) {
    const ch = payload[index] ?? "";
    if (ch === "'" || ch === '"') {
      const quoted = readEnvQuoted(payload, index, ch);
      word += quoted.text;
      index = quoted.next;
    } else if (ch === "\\" && index + 1 < payload.length) {
      word += payload[index + 1] ?? "";
      index += 2;
    } else {
      word += ch;
      index++;
    }
  }
  return { word, next: index };
}

function splitEnvString(payload: string): string[] {
  const result: string[] = [];
  let index = 0;
  while (index < payload.length) {
    while (index < payload.length && /\s/.test(payload[index] ?? "")) index++;
    if (index >= payload.length) break;
    const parsed = readEnvWord(payload, index);
    result.push(parsed.word);
    index = parsed.next;
  }
  return result;
}

const UNINSPECTABLE_SHELL_STDIN_REFUSAL =
  "drive pass guard: refusing a shell invocation reading an uninspectable script from stdin";

type EnvUnwrap = { kind: "argv"; argv: string[] } | { kind: "depth-limit" };

function splitEnvPayload(
  payload: string,
  rest: string[],
  depth: number,
): EnvUnwrap {
  return unwrapEnv([...splitEnvString(payload), ...rest], depth + 1);
}

function unwrapEnvShortBundle(
  bundle: string,
  args: string[],
  index: number,
  depth: number,
): { nextIndex: number; unwrapped?: EnvUnwrap } {
  const splitAt = bundle.indexOf("S");
  const valueAt = bundle.search(/[uC]/);
  if (splitAt >= 0 && (valueAt < 0 || splitAt < valueAt)) {
    const rest = bundle.slice(splitAt + 1);
    const payload = rest.length > 0 ? rest : (args[index + 1] ?? "");
    const after = rest.length > 0 ? index + 1 : index + 2;
    return {
      nextIndex: after,
      unwrapped: splitEnvPayload(payload, args.slice(after), depth),
    };
  }
  if (valueAt >= 0) {
    return {
      nextIndex: valueAt + 1 < bundle.length ? index + 1 : index + 2,
    };
  }
  return { nextIndex: index + 1 };
}

function unwrapEnvSplitOption(
  value: string,
  args: string[],
  index: number,
  depth: number,
): EnvUnwrap | null {
  if (value === "--split-string") {
    return splitEnvPayload(args[index + 1] ?? "", args.slice(index + 2), depth);
  }
  if (value.startsWith("--split-string=")) {
    return splitEnvPayload(
      value.slice("--split-string=".length),
      args.slice(index + 1),
      depth,
    );
  }
  return null;
}

function stepEnvOption(
  args: string[],
  index: number,
  depth: number,
): { nextIndex: number; done?: EnvUnwrap } {
  const value = args[index] ?? "";
  if (value === "--")
    return {
      nextIndex: index + 1,
      done: { kind: "argv", argv: args.slice(index + 1) },
    };
  if (/^[A-Za-z_][A-Za-z_0-9]*=/.test(value)) return { nextIndex: index + 1 };
  const split = unwrapEnvSplitOption(value, args, index, depth);
  if (split !== null) return { nextIndex: args.length, done: split };
  if (!value.startsWith("-"))
    return {
      nextIndex: index,
      done: { kind: "argv", argv: args.slice(index) },
    };
  if (!value.startsWith("--") && value.length > 1) {
    const bundle = unwrapEnvShortBundle(value.slice(1), args, index, depth);
    return bundle.unwrapped === undefined
      ? { nextIndex: bundle.nextIndex }
      : { nextIndex: args.length, done: bundle.unwrapped };
  }
  return { nextIndex: index + (ENV_OPTIONS_WITH_VALUE.has(value) ? 2 : 1) };
}

function unwrapEnv(args: string[], depth = 0): EnvUnwrap {
  if (depth >= MAX_SHELL_DEPTH) return { kind: "depth-limit" };
  let index = 0;
  while (index < args.length) {
    const step = stepEnvOption(args, index, depth);
    if (step.done !== undefined) return step.done;
    index = step.nextIndex;
  }
  return { kind: "argv", argv: [] };
}

function shortOptionConsumesNext(
  value: string,
  optionsWithValue: Set<string>,
): boolean {
  if (value.startsWith("--") || value.length <= 2) return false;
  for (let i = 1; i < value.length; i++) {
    if (optionsWithValue.has(`-${value[i]}`)) return i === value.length - 1;
  }
  return false;
}

function unwrapPrefixOptions(args: string[], rule: PrefixRule): string[] {
  let index = 0;
  while (index < args.length) {
    const value = args[index] ?? "";
    if (value === "--") {
      index++;
      break;
    }
    if (rule.allowAssignments && /^[A-Za-z_][A-Za-z_0-9]*=/.test(value)) {
      index++;
      continue;
    }
    if (!value.startsWith("-")) break;
    const takesNext =
      rule.optionsWithValue.has(value) ||
      shortOptionConsumesNext(value, rule.optionsWithValue);
    index += takesNext ? 2 : 1;
  }
  return args.slice(index + rule.skipPositionals);
}

function isCommandLookup(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--" || !arg.startsWith("-")) return false;
    if (arg.includes("v") || arg.includes("V")) return true;
  }
  return false;
}

function unwrapPrefix(name: string, args: string[]): EnvUnwrap | null {
  if (name === "env") return unwrapEnv(args);
  if (name === "command") {
    if (isCommandLookup(args)) return { kind: "argv", argv: [] };
    return {
      kind: "argv",
      argv: unwrapPrefixOptions(args, {
        optionsWithValue: new Set(),
        allowAssignments: false,
        skipPositionals: 0,
      }),
    };
  }
  const rule = PREFIX_RULES[name];
  return rule === undefined
    ? null
    : { kind: "argv", argv: unwrapPrefixOptions(args, rule) };
}

function findBunScriptIndex(argv: string[]): number {
  let index = 1;
  while (index < argv.length) {
    const value = argv[index] ?? "";
    if (value === "run" || value === "--") {
      index++;
      continue;
    }
    if (!value.startsWith("-")) return index;
    index += BUN_OPTIONS_WITH_VALUE.has(value) ? 2 : 1;
  }
  return index;
}

interface GovernedCommand {
  argv: string[];
  stdinFromFile: boolean;
}

function skipCommandWrapperOptions(
  argv: string[],
  start: number,
): GovernedCommand {
  let index = start;
  let stdinFromFile = false;
  while (index < argv.length) {
    const value = argv[index] ?? "";
    if (value === "--") return { argv: argv.slice(index + 1), stdinFromFile };
    if (!value.startsWith("--"))
      return { argv: argv.slice(index), stdinFromFile };
    if (value === "--stdin-file" || value === "--input") stdinFromFile = true;
    index += value === "--env" ? 3 : 2;
  }
  return { argv: [], stdinFromFile };
}

function unwrapGovernedCommand(argv: string[]): GovernedCommand | null {
  if (programName(argv[0] ?? "") !== "bun") return null;
  const scriptIndex = findBunScriptIndex(argv);
  if (!/(?:^|[\\/])shared[\\/]command\.ts$/.test(argv[scriptIndex] ?? ""))
    return null;
  return skipCommandWrapperOptions(argv, scriptIndex + 1);
}

function isShellFlagWithValue(value: string): boolean {
  return (
    value === "-o" || value === "+o" || SHELL_LONG_OPTIONS_WITH_VALUE.has(value)
  );
}

interface ShellInvocation {
  hasC: boolean;
  hasS: boolean;
  operand: string | null;
}

function recordShellShortFlags(
  value: string,
  flags: { hasC: boolean; hasS: boolean },
): void {
  if (!value.startsWith("-") || value.startsWith("--")) return;
  if (value.includes("c")) flags.hasC = true;
  if (value.includes("s")) flags.hasS = true;
}

function parseShellInvocation(args: string[]): ShellInvocation {
  const flags = { hasC: false, hasS: false };
  let index = 0;
  while (index < args.length) {
    const value = args[index] ?? "";
    if (value === "--" || value === "-") {
      index++;
      break;
    }
    if (isShellFlagWithValue(value)) {
      index += 2;
      continue;
    }
    if (!/^[+-][A-Za-z0-9-]+$/.test(value)) break;
    recordShellShortFlags(value, flags);
    index++;
  }
  return { ...flags, operand: args[index] ?? null };
}

const FORGE_MERGE_REFUSAL =
  "drive pass guard: refusing direct forge merge; a person merges the pull request";

const THREAD_RESOLUTION_REFUSAL =
  "drive pass guard: refusing direct review-thread resolution; resolve threads only through resolve-thread.ts";

const UNREADABLE_QUERY_REFUSAL =
  "drive pass guard: refusing a GraphQL query built by an expansion; pass it as literal, single-quoted text";

const UNREADABLE_SCRIPT_REFUSAL =
  "drive pass guard: refusing a shell script built by an expansion; pass it as literal, single-quoted text";

const UNREADABLE_ENDPOINT_REFUSAL =
  "drive pass guard: refusing an API write to an endpoint built by an expansion; pass the endpoint as literal text";

/** Inspect a script a child shell runs; null text means it cannot be read. */
function inspectScript(text: string | null, depth: number): string | null {
  if (text === null || text.includes(EXPANDED))
    return UNREADABLE_SCRIPT_REFUSAL;
  return walkShellCommands(text, refusalForCommand, depth + 1);
}

function inspectHereDoc(doc: HereDocRecord, depth: number): string | null {
  const body = doc.body ?? "";
  return inspectScript(doc.quoted ? body : expandingHereDocText(body), depth);
}

function inspectShellStdin(
  depth: number,
  input: CommandInput,
  hasS: boolean,
): string | null {
  for (const text of input.hereStrings) {
    const refusal = inspectScript(text, depth);
    if (refusal !== null) return refusal;
  }
  for (const doc of input.heredocs) {
    if (doc.body === undefined) {
      doc.asShellScript = inspectHereDoc;
      continue;
    }
    const refusal = inspectHereDoc(doc, depth);
    if (refusal !== null) return refusal;
  }
  const hasInlineStdin =
    input.heredocs.length > 0 || input.hereStrings.length > 0;
  if (input.externalStdin || (hasS && !hasInlineStdin)) {
    return UNINSPECTABLE_SHELL_STDIN_REFUSAL;
  }
  return null;
}

function inspectShellCommand(
  args: string[],
  depth: number,
  input: CommandInput,
): string | null {
  const parsed = parseShellInvocation(args);
  if (parsed.hasC) {
    return parsed.operand === null
      ? null
      : inspectScript(parsed.operand, depth);
  }
  // A process substitution is a script no one can read before it runs.
  if (parsed.operand === `${EXPANDED}()`) return UNREADABLE_SCRIPT_REFUSAL;
  if (parsed.operand !== null && !parsed.hasS) return null;
  return inspectShellStdin(depth, input, parsed.hasS);
}

function gitSubcommand(args: string[]): string[] {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    index += GIT_OPTIONS_WITH_VALUE.has(args[index] ?? "") ? 2 : 1;
  }
  return args.slice(index);
}

const API_OPTIONS_WITH_VALUE = new Set([
  ...["-f", "-F", "--field", "--raw-field", "--input", "--hostname"],
  ...["-H", "--header", "-q", "--jq", "-t", "--template"],
  ...["-X", "--method", "-p", "--preview", "--cache"],
]);

// `-i` takes no value, so another short option may be bundled after it.
const FIELD_OPTION = /^(?:-i*[fF]=?|--(?:raw-)?field(?:=|$))(.*)$/s;
const METHOD_OPTION = /^(?:-i*X=?|--method(?:=|$))(.*)$/s;

/** The values `gh api` reads for an option, however it is spelled. */
function apiValues(args: string[], option: RegExp): string[] {
  return args.flatMap((arg, index) => {
    const match = option.exec(arg);
    return match === null ? [] : [match[1] || (args[index + 1] ?? "")];
  });
}

/** An expansion that can supply the query: its field, or a whole argument. */
function expandedQuery(args: string[]): boolean {
  const field = apiValues(args, FIELD_OPTION).some((text) => {
    const [key = ""] = text.split("=", 1);
    return (
      key.includes(EXPANDED) || (key === "query" && text.includes(EXPANDED))
    );
  });
  return (
    field ||
    args.some(
      (arg, index) =>
        arg.startsWith(EXPANDED) &&
        !API_OPTIONS_WITH_VALUE.has(args[index - 1] ?? ""),
    )
  );
}

function isGraphqlEndpoint(args: string[]): boolean {
  return args.some((arg) =>
    /^(?:https?:\/\/[^/]+\/|\/)?(?:api\/)?graphql(?:[?#].*)?$/i.test(arg),
  );
}

function graphqlRefusal(args: string[]): string | null {
  if (!isGraphqlEndpoint(args)) return null;
  const merges = args.some((arg) =>
    /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/i.test(arg),
  );
  const fromFile =
    args.some((arg) => arg === "--input" || arg.startsWith("--input=")) ||
    apiValues(args, FIELD_OPTION).some((text) => /^query=@/i.test(text));
  if (merges || fromFile) return FORGE_MERGE_REFUSAL;
  return expandedQuery(args) ? UNREADABLE_QUERY_REFUSAL : null;
}

/**
 * Refuse direct `gh api graphql` `resolveReviewThread` calls from a pass's
 * shell tool so thread resolution goes through `resolve-thread.ts`. Kept at
 * the hook command layer so `resolve-thread.ts` itself can still run its own
 * `gh api graphql` subprocess once the reply check passes.
 */
function stripGraphqlLiterals(query: string): string {
  // One pass in source order, so a quote inside a comment (or a comment
  // marker inside a string) cannot hide executable text.
  return query.replace(
    /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n])*"|#[^\r\n]*/g,
    " ",
  );
}

function threadResolutionRefusal(name: string, args: string[]): string | null {
  if (name !== "gh" || args[0] !== "api" || !isGraphqlEndpoint(args)) {
    return null;
  }
  let placeholder = false;
  const resolvesThread = apiValues(args, FIELD_OPTION).some((text) => {
    const eq = text.indexOf("=");
    if (eq < 0 || text.slice(0, eq) !== "query") return false;
    const code = stripGraphqlLiterals(text.slice(eq + 1));
    // `gh` expands {owner}, {repo} and {branch} in typed field values before
    // sending, so such a placeholder can become a mutation name.
    if (/\{(?:owner|repo|branch)\}/.test(code)) placeholder = true;
    return /\bresolveReviewThread\b/i.test(code);
  });
  if (placeholder) return UNREADABLE_QUERY_REFUSAL;
  return resolvesThread ? THREAD_RESOLUTION_REFUSAL : null;
}

/** The arguments of `gh api` that no option takes; the endpoint is the first. */
function apiPositionals(args: string[]): string[] {
  const positionals: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("-")) positionals.push(arg);
    else if (
      API_OPTIONS_WITH_VALUE.has(arg) ||
      shortOptionConsumesNext(arg, API_OPTIONS_WITH_VALUE)
    )
      index++;
  }
  return positionals;
}

/** Whether the call may write: only a method and flags that can be read say not. */
function apiMayWrite(args: string[], positionals: string[]): boolean {
  const methods = apiValues(args, METHOD_OPTION);
  // A second positional built by an expansion can supply a method or a field.
  const hiddenFlags =
    positionals.length > 1 &&
    positionals.some((arg) => arg.startsWith(EXPANDED));
  const writes = methods.some(
    (method) =>
      /^(?:PUT|POST|PATCH)$/i.test(method) || method.includes(EXPANDED),
  );
  if (writes || hiddenFlags) return true;
  if (methods.some((method) => /^(?:GET|HEAD)$/i.test(method))) return false;
  return (
    apiValues(args, FIELD_OPTION).length > 0 ||
    args.some((arg) => arg === "--input" || arg.startsWith("--input="))
  );
}

function githubApiMerge(args: string[]): string | null {
  const positionals = apiPositionals(args);
  if (!apiMayWrite(args, positionals)) return null;
  const mergeEndpoint = args.some((arg) =>
    /^(?:https?:\/\/[^/]+)?\/?repos\/[^/]+\/[^/]+\/(?:pulls\/[^/]+\/merge|merges)(?:[?#].*)?$/.test(
      arg,
    ),
  );
  if (mergeEndpoint) return FORGE_MERGE_REFUSAL;
  // An expansion in the path can name any target: its value may hold `/` to
  // add segments, or `?` and `#` to drop the literal text that follows it.
  const path = (positionals[0] ?? "").replace(/[?#].*$/s, "");
  return path.includes(EXPANDED) ? UNREADABLE_ENDPOINT_REFUSAL : null;
}

/**
 * An argument naming a git `alias.*` configuration key, whether it defines one
 * inline (`git -c alias.p=push p`, `git -calias.p=push p`,
 * `git --config-env alias.p=V p`, `git --config-env=alias.p=V p`) or writes
 * one (`git config alias.p push`): the guarded subcommand hides behind a name
 * the guard cannot resolve, so any such invocation is refused. Git folds the
 * case of configuration section and variable names, so `Alias.P` is the same
 * key as `alias.p` and every matcher is case-insensitive.
 */
const GIT_ALIAS_ARG = /^alias\./i;

/** The same key attached to its configuration option, as git accepts both. */
const GIT_ATTACHED_ALIAS_ARG = /^(?:-c|--config-env=)alias\./i;

function refuseGit(args: string[]): string | null {
  if (
    args.some(
      (arg) => GIT_ALIAS_ARG.test(arg) || GIT_ATTACHED_ALIAS_ARG.test(arg),
    )
  ) {
    return "drive pass guard: refusing a git alias.* configuration; run the literal subcommand instead";
  }
  const [subcommand, ...parameters] = gitSubcommand(args);
  if (subcommand === "push")
    return "drive pass guard: refusing direct git push; push only through guarded-push.ts";
  if (subcommand === "pull")
    return "drive pass guard: refusing direct git pull (it fetches and merges); use base-sync.ts for the local base merge";
  const cleanup =
    parameters.length === 1 &&
    ["--abort", "--quit"].includes(parameters[0] ?? "");
  if (subcommand === "merge" && !cleanup)
    return "drive pass guard: refusing direct git merge; use base-sync.ts for the local base merge";
  return null;
}

function forgeSubcommands(args: string[]): string[] {
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--") break;
    if (FORGE_OPTIONS_WITH_VALUE.has(arg)) {
      index++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    words.push(arg);
    if (words.length >= 2) break;
  }
  return words;
}

function prMrMergeRefusal(args: string[]): string | null {
  const [group, action] = forgeSubcommands(args);
  return (group === "pr" || group === "mr") && action === "merge"
    ? FORGE_MERGE_REFUSAL
    : null;
}

/**
 * `hub` forwards unknown subcommands to git, so `hub push`, `hub merge` and
 * `hub pull` reach git under a program name the git rule never sees; its own
 * `merge` is a local pull-request merge, refused the same way.
 */
function hubRefusal(args: string[]): string | null {
  const forwarded = refuseGit(args);
  return forwarded !== null ? forwarded : prMrMergeRefusal(args);
}

function forgeRefusal(name: string, args: string[]): string | null {
  if (name === "hub") return hubRefusal(args);
  if (name !== "gh" && name !== "glab") return null;
  if (name === "gh" && args[0] === "api") {
    return graphqlRefusal(args) ?? githubApiMerge(args);
  }
  return prMrMergeRefusal(args);
}

const FILE_INPUT: CommandInput = {
  heredocs: [],
  hereStrings: [],
  externalStdin: true,
};

type CommandStep = EnvUnwrap & { stdin: CommandInput };

function unwrapCommandStep(
  name: string,
  args: string[],
  argv: string[],
  stdin: CommandInput,
): CommandStep | null {
  const prefix = unwrapPrefix(name, args);
  if (prefix !== null) return { ...prefix, stdin };
  const governed = unwrapGovernedCommand(argv);
  if (governed === null) return null;
  return {
    kind: "argv",
    argv: governed.argv,
    stdin: governed.stdinFromFile ? FILE_INPUT : stdin,
  };
}

function inspectShell(
  name: string,
  args: string[],
  depth: number,
  stdin: CommandInput,
): string | null {
  return name === "eval"
    ? inspectScript(args.join(" "), depth)
    : inspectShellCommand(args, depth, stdin);
}

function directActionRefusal(name: string, args: string[]): string | null {
  return forgeRefusal(name, args) ?? threadResolutionRefusal(name, args);
}

function refusalForCommand(
  argv: string[],
  depth: number,
  input: CommandInput,
): string | null {
  let current = argv;
  let stdin = input;
  for (let hops = 0; hops < MAX_SHELL_DEPTH; hops++) {
    if (current.length === 0) return null;
    const [program = "", ...args] = current;
    const name = programName(program);
    if (name === "git") return refuseGit(args);
    const direct = directActionRefusal(name, args);
    if (direct !== null) return direct;
    if (name === "eval" || SHELL_EXECUTABLES.has(name))
      return inspectShell(name, args, depth, stdin);
    const next = unwrapCommandStep(name, args, current, stdin);
    if (next === null) return null;
    if (next.kind === "depth-limit") return DEPTH_LIMIT_REFUSAL;
    ({ argv: current, stdin } = next);
  }
  return current.length > 0 ? DEPTH_LIMIT_REFUSAL : null;
}

/**
 * Why a single direct program invocation (`[program, ...args]`) is refused
 * inside a drive pass, or null when no guarded git or forge action was found.
 * Shared with the process-boundary PATH shims so they enforce the exact same
 * rules as the pre-tool hook.
 */
export function refusalForArgv(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env[PASS_GUARD_ENV] !== "1") return null;
  if (argv.length === 0) return null;
  const [program = "", ...args] = argv;
  const name = programName(program);
  if (name === "git") return refuseGit(args);
  return forgeRefusal(name, args);
}

/** Why a pass command is refused, or null when no guarded action was found. */
export function refusalFor(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env[PASS_GUARD_ENV] !== "1") return null;
  try {
    return walkShellCommands(command, refusalForCommand);
  } catch {
    // A hook that fails lets the call run, so a failed inspection refuses.
    return "drive pass guard: refusing a command the guard could not inspect";
  }
}

const SHELL_TOOLS = new Set(["Bash", "exec_command", "functions.exec_command"]);

function isShellCall(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const tool = payload.tool_name;
  return typeof tool === "string" && SHELL_TOOLS.has(tool);
}

/** Check one hook payload before the runtime executes it. */
export function refusalFromPayload(
  payload: unknown,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env[PASS_GUARD_ENV] !== "1") return null;
  if (!isRecord(payload))
    return "drive pass guard: refusing an unreadable hook payload — the payload is not a JSON object";
  const command = commandFromPayload(payload);
  if (command !== null) return refusalFor(command, env);
  return isShellCall(payload)
    ? "drive pass guard: refusing a shell tool call with no readable command"
    : null;
}
