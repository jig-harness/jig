/** Refuse direct pushes and merges from an unattended drive pass. */

export const PASS_GUARD_ENV = "JIG_DRIVE_PASS_GUARD";

/** Return the shell command carried by Claude Code or Codex's hook payload. */
export function commandFromPayload(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  for (const candidate of [record.tool_input, record.input]) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const command = (candidate as Record<string, unknown>).command;
    if (typeof command === "string") return command;
  }
  return null;
}

/**
 * Split the normal shell forms the runtimes hand to a command tool. This is
 * deliberately not a shell interpreter: eval, aliases and generated command
 * text remain outside this hook's syntax.
 */
function segments(command: string): string[] {
  const result: string[] = [];
  let start = 0;
  let hereDocEnd = 0;
  const tokens =
    /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\\[\s\S]|[$<>]\(|<<<|<<|[;&|\n]/g;
  for (
    let match = tokens.exec(command);
    match !== null;
    match = tokens.exec(command)
  ) {
    const { 0: token, index } = match;
    if (token === "<<") hereDocEnd = endOfHereDoc(command, index, hereDocEnd);
    // A substitution's separators belong to its own command line.
    if (token.endsWith("(")) {
      const end = matchingParenthesis(command, index + token.length);
      if (end !== null) tokens.lastIndex = end + 1;
      continue;
    }
    if (!/^[;&|\n]$/.test(token)) continue;
    result.push(command.slice(start, index));
    start = (token === "\n" ? Math.max(index, hereDocEnd) : index) + 1;
    tokens.lastIndex = start;
  }
  result.push(command.slice(start));
  return result;
}

function endOfHereDoc(
  command: string,
  start: number,
  previousEnd: number,
): number {
  const opener = /^<<(-?)[ \t]*(['"]?)([\w.-]+)\2/.exec(command.slice(start));
  if (opener === null) return previousEnd;
  const [, stripTabs, , delimiter] = opener;
  let end = Math.max(command.indexOf("\n", start), previousEnd);
  while (end < command.length) {
    const next = command.indexOf("\n", end + 1);
    const line = command.slice(end + 1, next < 0 ? undefined : next);
    if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter)
      return next < 0 ? command.length : next;
    if (next < 0) break;
    end = next;
  }
  return previousEnd;
}

function words(segment: string): string[] {
  const pattern = /(?:[^\s"'\\]+|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S])+/g;
  return Array.from(segment.matchAll(pattern), ([word]) =>
    word.replace(
      /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g,
      (
        _,
        single: string | undefined,
        double: string | undefined,
        escaped: string | undefined,
      ) =>
        single ??
        double?.replace(/\\(["\\$`])/g, "$1") ??
        (escaped === "\n" ? "" : (escaped ?? "")),
    ),
  ).filter(Boolean);
}

const PREFIXES = new Set(["env", "sudo", "command", "exec", "nohup", "time"]);
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

function programName(path: string): string {
  return (path.split(/[\\/]/).at(-1) ?? "")
    .toLowerCase()
    .replace(/\.(?:exe|cmd)$/, "");
}

function commandWordsFromValues(values: string[]): string[] {
  let index = 0;
  while (index < values.length) {
    const value = values[index] ?? "";
    if (/^[a-zA-Z_][a-zA-Z_0-9]*=/.test(value)) {
      index++;
      continue;
    }
    if (value === "!" || value === "{" || value === "(") {
      index++;
      continue;
    }
    if (!PREFIXES.has(programName(value))) break;
    index = prefixCommandEnd(values, index);
  }
  // A governed wrapper can expose another prefix (for example
  // `bun shared/command.ts -- env git push`). Normalize that argv too.
  const sliced = values.slice(index);
  const unwrapped = unwrapGovernedCommand(sliced);
  return unwrapped === sliced ? unwrapped : commandWordsFromValues(unwrapped);
}

/** Skip options understood by command prefixes before their wrapped program. */
function prefixCommandEnd(values: string[], prefix: number): number {
  const name = programName(values[prefix] ?? "");
  const options =
    name === "env"
      ? ENV_OPTIONS_WITH_VALUE
      : name === "sudo"
        ? SUDO_OPTIONS_WITH_VALUE
        : name === "exec"
          ? EXEC_OPTIONS_WITH_VALUE
          : name === "time"
            ? TIME_OPTIONS_WITH_VALUE
            : EMPTY_OPTIONS;
  return prefixOptionsEnd(values, prefix + 1, options, name === "env");
}

const EMPTY_OPTIONS = new Set<string>();
const ENV_OPTIONS_WITH_VALUE = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-S",
  "--split-string",
]);
const SUDO_OPTIONS_WITH_VALUE = new Set([
  "-u",
  "-g",
  "-h",
  "-p",
  "-r",
  "-t",
  "-C",
  "--user",
  "--group",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--close-from",
]);
const EXEC_OPTIONS_WITH_VALUE = new Set(["-a"]);
const TIME_OPTIONS_WITH_VALUE = new Set(["-f", "--format", "-o", "--output"]);

function prefixOptionsEnd(
  values: string[],
  index: number,
  optionsWithValue: Set<string>,
  assignments: boolean,
): number {
  while (index < values.length) {
    const value = values[index] ?? "";
    if (value === "--") return index + 1;
    if (assignments && /^[a-zA-Z_][a-zA-Z_0-9]*=/.test(value)) {
      index++;
      continue;
    }
    if (!value.startsWith("-")) return index;
    index += optionsWithValue.has(value) ? 2 : 1;
  }
  return index;
}

function unwrapGovernedCommand(argv: string[]): string[] {
  if (programName(argv[0] ?? "") !== "bun") return argv;
  const script = argv.findIndex(
    (value, i) => i > 0 && !value.startsWith("-") && value !== "run",
  );
  if (script < 0 || !/(?:^|\/)shared\/command\.ts$/.test(argv[script] ?? ""))
    return argv;
  return argv.slice(commandArgumentStart(argv, script + 1));
}

function commandArgumentStart(argv: string[], index: number): number {
  while (index < argv.length) {
    const value = argv[index] ?? "";
    if (value === "--") return index + 1;
    if (!value.startsWith("--")) return index;
    index += value === "--env" ? 3 : 2;
  }
  return index;
}

function gitSubcommand(args: string[]): string[] {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    index += GIT_OPTIONS_WITH_VALUE.has(args[index] ?? "") ? 2 : 1;
  }
  return args.slice(index);
}

function githubApiMerge(args: string[]): boolean {
  if (args[0] !== "api") return false;
  const mergeEndpoint = args.some((arg) =>
    /^(?:\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge|\/?repos\/[^/]+\/[^/]+\/merges)$/.test(
      arg,
    ),
  );
  const explicitWrite = args.some(
    (arg, index) =>
      /^(?:--method=|-X)(?:PUT|POST)$/i.test(arg) ||
      (["--method", "-X"].includes(arg) &&
        /^(?:PUT|POST)$/i.test(args[index + 1] ?? "")),
  );
  const explicitGet = args.some(
    (arg, index) =>
      /^--method=GET$/i.test(arg) ||
      (["--method", "-X"].includes(arg) &&
        /^GET$/i.test(args[index + 1] ?? "")),
  );
  const fields = args.some(
    (arg) =>
      ["--field", "-f", "--raw-field", "-F", "--input"].includes(arg) ||
      /^(?:--(?:field|raw-field|input)=|-[fF].+)/.test(arg),
  );
  return mergeEndpoint && (explicitWrite || (!explicitGet && fields));
}

function refuseGit(args: string[]): string | null {
  const [subcommand, ...parameters] = gitSubcommand(args);
  if (subcommand === "push")
    return "drive pass guard: refusing direct git push; push only through guarded-push.ts";
  const cleanup =
    parameters.length === 1 &&
    ["--abort", "--quit"].includes(parameters[0] ?? "");
  if (subcommand === "merge" && !cleanup)
    return "drive pass guard: refusing direct git merge; use base-sync.ts for the local base merge";
  return null;
}

function isForgeMerge(name: string, args: string[]): boolean {
  if (name === "gh" && githubApiMerge(args)) return true;
  return (
    new Set("gh glab hub".split(" ")).has(name) &&
    ["pr", "mr"].includes(args[0] ?? "") &&
    args[1] === "merge"
  );
}

function refusalForArgv([program, ...args]: string[]): string | null {
  const name = programName(program ?? "");
  if (name === "git") return refuseGit(args);
  if (isForgeMerge(name, args))
    return "drive pass guard: refusing direct forge merge; a person merges the pull request";
  return null;
}

const COMPOUND_COMMAND_PREFIXES = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
]);

function commandCandidates(values: string[]): string[][] {
  return [
    values,
    ...compoundCommandWords(values),
    ...envSplitStringWords(values),
  ];
}

/**
 * Every place inside one command line where another command can start: after
 * a reserved word or a case pattern, or inside a grouping parenthesis. A
 * candidate that opens with a parenthesis is searched again, so
 * `(if git push; then :; fi)` reaches the push.
 */
function compoundCommandWords(values: string[]): string[][] {
  const candidates: string[][] = [];
  for (let index = 0; index < values.length; index++) {
    const previous = values[index - 1] ?? "";
    const current = values[index] ?? "";
    if (/^[$<>]?\(+/.test(current)) {
      const inner = [
        ...words(current.replace(/^[$<>]?\(+/, "").replace(/\)+$/, "")),
        ...values.slice(index + 1),
      ];
      candidates.push(inner, ...compoundCommandWords(inner));
    } else if (
      COMPOUND_COMMAND_PREFIXES.has(previous) ||
      (index > 0 && previous.endsWith(")"))
    )
      candidates.push(values.slice(index));
  }
  return candidates;
}

function matchingParenthesis(text: string, start: number): number | null {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let index = start; index < text.length; index++) {
    const quoted = quotedTextEnd(text, index, quote);
    if (quoted !== null) {
      ({ index, quote } = quoted);
      continue;
    }
    const current = text[index] ?? "";
    if (current === "(") depth++;
    if (current === ")" && --depth === 0) return index;
  }
  return null;
}

function envSplitStringWords(values: string[]): string[][] {
  const env = values.findIndex((value) => programName(value) === "env");
  if (env < 0) return [];
  const option = values.findIndex(
    (value, index) =>
      index > env &&
      (value === "-S" ||
        value === "--split-string" ||
        value.startsWith("--split-string=")),
  );
  const payload = splitStringPayload(values, option);
  if (payload === null) return [];
  const payloadEnd =
    values[option] === "-S" || values[option] === "--split-string"
      ? option + 2
      : option + 1;
  return [[...words(payload), ...values.slice(payloadEnd)]];
}

function splitStringPayload(values: string[], option: number): string | null {
  const value = values[option] ?? "";
  if (value === "-S" || value === "--split-string")
    return values[option + 1] ?? "";
  return value.startsWith("--split-string=")
    ? value.slice("--split-string=".length)
    : null;
}

function unquotedHereDocBodies(command: string): string[] {
  const result: string[] = [];
  const opener = /<<(-?)[ \t]*(['"]?)([\w.-]+)\2/g;
  for (
    let match = opener.exec(command);
    match !== null;
    match = opener.exec(command)
  ) {
    const [, stripTabs, quote, delimiter] = match;
    if (quote) continue;
    const bodyStart = command.indexOf("\n", match.index) + 1;
    if (bodyStart === 0) continue;
    const lines = command.slice(bodyStart).split("\n");
    const body: string[] = [];
    for (const line of lines) {
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
      body.push(line);
    }
    result.push(body.join("\n"));
  }
  return result;
}

function refusalInText(
  command: string,
  allowQuotedExpansions = false,
): string | null {
  for (const segment of segments(command)) {
    for (const argv of commandCandidates(words(segment))) {
      const refusal = refusalForArgv(commandWordsFromValues(argv));
      if (refusal !== null) return refusal;
    }
    // A substitution's body is a full command line: check it through the
    // same compound, wrapper and substitution paths as the outer command.
    for (const body of expansionBodies(segment, allowQuotedExpansions)) {
      const refusal = refusalInText(body, allowQuotedExpansions);
      if (refusal !== null) return refusal;
    }
  }
  return null;
}

/**
 * The bodies of the command and process substitutions in one command line.
 * A `$(` counts wherever it appears; a backtick counts outside single quotes,
 * or anywhere when `allowQuotedBackticks` is set (an unquoted heredoc body).
 */
function expansionBodies(text: string, allowQuotedBackticks = false): string[] {
  const bodies: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index++) {
    const quoted = quotedTextEnd(text, index, quote);
    if (quoted !== null) {
      ({ index, quote } = quoted);
      if (!allowQuotedBackticks) continue;
    }
    const body = expansionAt(text, index, allowQuotedBackticks ? null : quote);
    if (body === null) continue;
    bodies.push(text.slice(body.start, body.end));
    index = body.end;
  }
  return bodies;
}

function expansionAt(
  text: string,
  index: number,
  quote: "'" | '"' | null,
): { start: number; end: number } | null {
  if (["$(", "<(", ">("].some((opener) => text.startsWith(opener, index))) {
    const end = matchingParenthesis(text, index + 2);
    return end === null ? null : { start: index + 2, end };
  }
  const end = backtickEnd(text, index, quote);
  return end === null ? null : { start: index + 1, end };
}

function quotedTextEnd(
  text: string,
  index: number,
  quote: "'" | '"' | null,
): { index: number; quote: "'" | '"' | null } | null {
  const current = text[index] ?? "";
  if (current === "\\" && quote !== "'") return { index: index + 1, quote };
  if (current === "'" && quote !== '"')
    return { index, quote: quote === "'" ? null : "'" };
  if (current === '"' && quote !== "'")
    return { index, quote: quote === '"' ? null : '"' };
  return null;
}

function backtickEnd(
  text: string,
  index: number,
  quote: "'" | '"' | null,
): number | null {
  if (text[index] !== "`" || quote === "'") return null;
  const end = text.indexOf("`", index + 1);
  return end < 0 ? null : end;
}

function refusalInUnquotedHereDocs(command: string): string | null {
  for (const body of unquotedHereDocBodies(command)) {
    const refusal = refusalInText(body, true);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** Why a pass command is refused, or null when no guarded action was found. */
export function refusalFor(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env[PASS_GUARD_ENV] !== "1") return null;
  return refusalInText(command) ?? refusalInUnquotedHereDocs(command);
}

const SHELL_TOOLS = new Set(["Bash", "exec_command", "functions.exec_command"]);

function isShellCall(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const tool = (payload as Record<string, unknown>).tool_name;
  return typeof tool === "string" && SHELL_TOOLS.has(tool);
}

/** Check one hook payload before the runtime executes it. */
export function refusalFromPayload(
  payload: unknown,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env[PASS_GUARD_ENV] !== "1") return null;
  const command = commandFromPayload(payload);
  if (command !== null) return refusalFor(command, env);
  return isShellCall(payload)
    ? "drive pass guard: refusing a shell tool call with no readable command"
    : null;
}
