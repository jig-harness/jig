/**
 * Gate-to-CI comparison: compares the configured `gates.command` (and the
 * package scripts and runner files it invokes) against the `run` steps of the
 * CI jobs behind the required checks (or the jobs pull requests run).
 */
import { readFileSync, statSync } from "node:fs";
import {
  ASSIGNMENT,
  type CiJob,
  ciJobs,
  commandWords,
  makefileOf,
  packageScripts,
  scan,
  texts,
} from "../../../shared/detect.ts";
import { onDisk } from "./repo.ts";
import { at, type Finding } from "./schema.ts";

type Config = Record<string, unknown>;

export const BUILTINS = new Set([
  "echo",
  "test",
  "[",
  "true",
  "false",
  "exit",
  "export",
  "set",
  "printf",
  ":",
]);

export const RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);

/**
 * Each runner's own commands. Any other first word is a package script for
 * `bun`, `pnpm` and `yarn`; for `npm` only `test` is.
 */
export const RUNNER_COMMANDS: Record<string, Set<string>> = {
  bun: new Set(
    "run test x exec repl install i add a remove rm update outdated link unlink pm build init create c upgrade publish patch audit info why".split(
      " ",
    ),
  ),
  pnpm: new Set(
    "add install i update up remove rm link unlink import rebuild prune fetch patch patch-commit audit list ls outdated why licenses run exec dlx create publish pack store root bin setup init deploy doctor config env server".split(
      " ",
    ),
  ),
  yarn: new Set(
    "add audit autoclean bin cache config create dlx exec explain info init install link list node npm outdated pack patch plugin rebuild remove run set unlink unplug up upgrade upgrade-interactive version why workspace workspaces constraints dedupe import licenses login logout owner publish tag team global help policies check".split(
      " ",
    ),
  ),
};

export const NPM_SCRIPT_ALIASES = new Set(["test", "t", "tst"]);

/** Flags that make a runner or make read another directory or file. */
export const ELSEWHERE = new Set([
  "--filter",
  "-F",
  "-w",
  "--workspace",
  "--prefix",
  "--cwd",
  "--dir",
  "-C",
  "-f",
  "--file",
  "--makefile",
]);

/** Flags whose next word is their value, not a script or target. */
const VALUE_FLAGS = new Set([...ELSEWHERE, "-j", "--jobs"]);

/** The words of a command that are neither flags nor a flag's value. */
export function operandsOf(args: string[]): string[] {
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-")) operands.push(arg);
    else if (VALUE_FLAGS.has(arg)) i++;
  }
  return operands;
}

export const SCRIPT_FILE = /\.(m?[jt]s|cjs|tsx|jsx)$/;

/**
 * Whether a check name is the one `job` reports: its name, or with a matrix
 * suffix; a name built from an expression matches on the text before it.
 */
function reportsCheck(job: CiJob, check: string): boolean {
  const c = check.toLowerCase();
  const expression = job.name.indexOf("${{");
  if (expression >= 0) {
    const prefix = job.name.slice(0, expression).trim().toLowerCase();
    return prefix !== "" && c.startsWith(prefix);
  }
  const n = job.name.toLowerCase();
  return c === n || c.startsWith(`${n} (`) || c === job.id.toLowerCase();
}

/** Programs and commands a CI step runs to set up, not to check. */
const SETUP_PROGRAMS = new Set([
  ...BUILTINS,
  "unset",
  "cd",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "ln",
  "cat",
  "ls",
  "tee",
  "touch",
  "chmod",
  "sleep",
  "curl",
  "wget",
  "git",
  "gh",
  "sudo",
  "apt",
  "apt-get",
  "brew",
  "corepack",
]);

const SETUP_COMMAND =
  /^(npm (ci|install|i)|pnpm (install|i|fetch)|yarn install|yarn(?=(\s+-\S*)*$)|bun (install|i)|pipx? install|pip3 install|python3? -m pip install|poetry install|uv (sync|pip)|bundle install|go mod download|cargo fetch|mise (install|use|trust)|(npx |bunx |pnpm exec |pnpm dlx )?playwright install)(\s|$)/;

/** Leading `NAME=value` / `NAME+=value` words before the command (including after `env`/`exec`). */
function inlineAssignments(segment: string[]): string[] {
  const found: string[] = [];
  let rest = segment;
  while (rest.length > 0) {
    let i = 0;
    while (i < rest.length && ASSIGNMENT.test(rest[i] ?? "")) {
      found.push(rest[i] ?? "");
      i++;
    }
    rest = rest.slice(i);
    if (rest[0] !== "env" && rest[0] !== "exec") break;
    if (rest[1]?.startsWith("-")) break;
    rest = rest.slice(1);
  }
  return found;
}

/** The package script a runner command runs (`npm test`, `pnpm lint`, `bun run gates`), if any. */
function scriptRun(
  words: string[],
  scripts: Record<string, string>,
): string | undefined {
  const [program, ...args] = words;
  if (program === undefined || !RUNNERS.has(program)) return undefined;
  if (args.some((a) => ELSEWHERE.has(a.split("=")[0] ?? ""))) return undefined;
  const [first, second] = operandsOf(args);
  if (first === "run" || first === "run-script") return second;
  if (first === undefined) return undefined;
  if (program === "npm")
    return NPM_SCRIPT_ALIASES.has(first) ? "test" : undefined;
  if (RUNNER_COMMANDS[program]?.has(first)) return undefined;
  return Object.hasOwn(scripts, first) ? first : undefined;
}

/** One command of a command line, as the gate comparison reads it. */
interface RunKey {
  /** `script:<name>` for a package script, else its program and operands. */
  key: string;
  setup: boolean;
  script?: string;
  /** The operands that name files, such as `scripts/check.ts`. */
  files: string[];
  program: string;
  /** Exact inline `NAME=value` / `NAME+=value` words set on this segment. */
  inlineEnv: string[];
}

/**
 * The comparable commands of one command line; null for a line this scan
 * cannot read as a shell would (expressions, redirections, a `cd`), which is
 * left out rather than guessed at.
 */
function lineKeys(
  line: string,
  scripts: Record<string, string>,
): RunKey[] | null {
  if (line.includes("${{")) return null;
  const { segments, syntax, unsupported } = scan(line);
  if (syntax !== null || unsupported !== null) return null;
  const keys: RunKey[] = [];
  for (const segment of segments) {
    const words = commandWords(segment);
    if (typeof words === "string" || words[0] === "cd") return null;
    const [program, ...args] = words;
    if (program === undefined) continue;
    const operands = operandsOf(args);
    const script = scriptRun(words, scripts);
    // Flags are left out: `bun test --coverage` runs what `bun test` does.
    keys.push({
      key:
        script === undefined
          ? [program, ...operands].join(" ")
          : `script:${script}`,
      setup: SETUP_PROGRAMS.has(program) || SETUP_COMMAND.test(words.join(" ")),
      ...(script === undefined ? {} : { script }),
      files: [program, ...operands].filter(
        (w) => w.includes("/") || SCRIPT_FILE.test(w),
      ),
      program,
      inlineEnv: inlineAssignments(segment),
    });
  }
  return keys;
}

/** What the gate command runs, compared by text. */
interface GateRun {
  /** Its commands, and those of each package script it runs, one level deep. */
  keys: Set<string>;
  /** Inline assignments set on `gates.command` for each covered key. */
  keyEnvs: Map<string, Set<string>[]>;
  /** The files and makefile it runs, which may run more by name. */
  texts: RunFile[];
}

/** A file a command runs: its name, which tells its language, and its text. */
interface RunFile {
  name: string;
  text: string;
}

/** The text of a file a command runs, when it is a readable file of modest size. */
function runFileText(root: string, name: string): RunFile[] {
  const path = onDisk(root, name);
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size < 1_000_000
    ? [{ name, text: readFileSync(path, "utf8") }]
    : [];
}

function gateRun(
  command: string,
  scripts: Record<string, string>,
  root: string,
): GateRun {
  const run: GateRun = { keys: new Set(), keyEnvs: new Map(), texts: [] };
  const add = (k: RunKey, inheritedEnv: string[] = []) => {
    run.keys.add(k.key);
    const envs = run.keyEnvs.get(k.key) ?? [];
    envs.push(new Set([...inheritedEnv, ...k.inlineEnv]));
    run.keyEnvs.set(k.key, envs);
    for (const file of k.files) run.texts.push(...runFileText(root, file));
    const makefile = k.program === "make" ? makefileOf(root) : undefined;
    if (makefile !== undefined) run.texts.push(...runFileText(root, makefile));
  };
  for (const k of lineKeys(command, scripts) ?? []) {
    add(k);
    const body = k.script === undefined ? undefined : scripts[k.script];
    if (body !== undefined)
      for (const inner of lineKeys(body, scripts) ?? [])
        add(inner, k.inlineEnv);
  }
  return run;
}

/** Words that run the file named after them: a shell, a script runtime, `source`. */
const RUNNER =
  "(?:bash|sh|zsh|dash|ksh|fish|pwsh|bun(?:\\s+run)?|node|deno\\s+run(?:\\s+-\\S+)*|tsx|ts-node|python3?|ruby|perl|source|\\.)";
/** Where a shell line or makefile recipe starts a command, a command substitution included. */
const COMMAND_START =
  "(?:^|[;&|`]|\\$\\(|\\b(?:then|do|else|exec)\\s)\\s*[@-]?";
/** A call that runs the program its first argument names. */
const SPAWN =
  "(?:\\bspawn(?:Sync)?|\\bexecFile(?:Sync)?|\\bexec(?:Sync)?|\\$)\\s*\\(?\\s*\\[?\\s*";
/** A call that runs a program with its arguments, as a list or one by one. */
const ARGV_CALL =
  "\\b(?:run|spawn(?:Sync)?|execFile(?:Sync)?|execa(?:Sync)?|call|check_call|check_output|Popen)\\s*\\(\\s*\\[?\\s*";

/** The language a runner's text is read in, which decides its comments and strings. */
type Dialect = "shell" | "js" | "python";

/** A file's language, by its extension, else its `#!` line; a shell (or makefile) otherwise. */
function dialectOf(run: RunFile): Dialect {
  const ext = /\.([A-Za-z]+)$/.exec(run.name)?.[1]?.toLowerCase();
  if (ext !== undefined && /^[cm]?[jt]sx?$/.test(ext)) return "js";
  if (ext === "py") return "python";
  const shebang = /^#!.*/.exec(run.text)?.[0] ?? "";
  if (/\b(?:node|bun|deno|tsx|ts-node)\b/.test(shebang)) return "js";
  if (/\bpython/.test(shebang)) return "python";
  return "shell";
}

/**
 * Where a lexer is: code (the top level, a shell `$(…)` or a JavaScript
 * `${…}`, with the brackets it has open), a shell double-quoted string, a
 * shell backtick substitution, the body of a shell here-document whose
 * delimiter is unquoted, or a JavaScript template's text.
 */
interface Frame {
  kind: "code" | "paren" | "interp" | "dq" | "tick" | "body" | "template";
  depth: number;
  /** Shell here-documents opened on the current line, whose bodies start on the next. */
  heredocs?: Heredoc[];
  /** In a `body` frame: the here-document it is the body of. */
  doc?: Heredoc;
  /** In a `body` frame: the last position of the logical line being read. */
  lineEnd?: number;
}

/**
 * A shell here-document: its closing word with quotes removed, whether `<<-`
 * lets tabs indent it, and whether any part of the delimiter was quoted,
 * which leaves the whole body text.
 */
interface Heredoc {
  word: string;
  tabs: boolean;
  quoted: boolean;
}

/**
 * One step of a lexer at position `i`: marks the positions it reads that are
 * code and returns the last position it read.
 */
type LexStep = (
  text: string,
  i: number,
  code: boolean[],
  stack: Frame[],
) => number;

/**
 * For each position of a text, whether it is code rather than the inside of
 * a string or a comment, read by one language's step. State carries across
 * lines; an opening quote counts as code.
 */
function lex(text: string, step: LexStep): boolean[] {
  const code: boolean[] = new Array(text.length).fill(false);
  const stack: Frame[] = [{ kind: "code", depth: 0 }];
  for (let i = 0; i < text.length; i++) i = step(text, i, code, stack);
  return code;
}

/** The last position of the line `i` is on. */
function lineEnd(text: string, i: number): number {
  const end = text.indexOf("\n", i);
  return (end === -1 ? text.length : end) - 1;
}

/**
 * The position that ends a string opened at `i` by `close`: its closing
 * quote, the end of the line when it cannot span lines, or the end of the text.
 */
function stringEnd(
  text: string,
  i: number,
  close: string,
  { escapes, oneLine }: { escapes: boolean; oneLine: boolean },
): number {
  for (let j = i + close.length; j < text.length; j++) {
    if (escapes && text[j] === "\\") j++;
    else if (text.startsWith(close, j)) return j + close.length - 1;
    else if (oneLine && text[j] === "\n") return j;
  }
  return text.length;
}

/** Counts a bracket in a frame that tracks them, leaving the frame when its last one closes. */
function nest(
  c: string | undefined,
  [open, close]: string,
  stack: Frame[],
): void {
  const top = stack[stack.length - 1];
  if (top === undefined) return;
  if (c === open) top.depth++;
  else if (c === close && --top.depth === 0) stack.pop();
}

/** A shell command substitution opening at `i`, entered; the last position read, if one opens. */
function shellSubstitution(
  text: string,
  i: number,
  code: boolean[],
  stack: Frame[],
): number | undefined {
  if (text.startsWith("$(", i)) {
    code[i] = code[i + 1] = true;
    stack.push({ kind: "paren", depth: 1 });
    return i + 1;
  }
  if (text[i] !== "`") return undefined;
  code[i] = true;
  stack.push({ kind: "tick", depth: 0 });
  return i;
}

/**
 * The shell word starting at `i`, up to an unquoted blank, newline or
 * operator character: its text with quotes removed, whether any of it was
 * quoted, and the position after it. Undefined where no word starts, or for
 * a quote left open on its line; a quoted empty word (`''`) is a word.
 */
function shellWord(
  text: string,
  i: number,
): { word: string; quoted: boolean; end: number } | undefined {
  let word = "";
  let quoted = false;
  let j = i;
  while (j < text.length && !/[\s;&|<>()]/.test(text[j] ?? "")) {
    const part = wordPart(text, j);
    if (part === undefined) return undefined;
    word += part.text;
    quoted ||= part.quoted;
    j = part.end;
  }
  return j === i ? undefined : { word, quoted, end: j };
}

/**
 * One character of a shell word at `j`, or the quoted run it opens: its text
 * with quotes removed, whether it was quoted, and the position after it.
 * Inside double quotes a backslash escapes only `$`, a backtick, `"` and
 * itself, as the shell's quote removal does. Undefined for a quote left open
 * on its line.
 */
function wordPart(
  text: string,
  j: number,
): { text: string; quoted: boolean; end: number } | undefined {
  const c = text[j] ?? "";
  if (c === "\\") return { text: text[j + 1] ?? "", quoted: true, end: j + 2 };
  if (c !== "'" && c !== '"') return { text: c, quoted: false, end: j + 1 };
  let part = "";
  for (let k = j + 1; k < text.length && text[k] !== "\n"; k++) {
    const d = text[k] ?? "";
    if (d === c) return { text: part, quoted: true, end: k + 1 };
    const next = text[k + 1] ?? "";
    if (c === '"' && d === "\\" && /[$`"\\]/.test(next)) {
      part += next;
      k++;
    } else part += d;
  }
  return undefined;
}

/** Whether a line ends in a backslash that escapes its newline: an odd run of them. */
function continues(line: string): boolean {
  return /(?:^|[^\\])(?:\\\\)*\\$/.test(line);
}

/**
 * The here-document body line starting at `start`, and its last position.
 * An unquoted body joins a line ending in a backslash-newline to the next,
 * before its closing line is looked for; a quoted body's lines are its
 * physical lines.
 */
function bodyLine(
  text: string,
  start: number,
  { quoted }: Heredoc,
): { line: string; end: number } {
  let line = "";
  for (let at = start; ; ) {
    const end = lineEnd(text, at);
    const physical = text.slice(at, end + 1);
    if (quoted || !continues(physical) || text[end + 1] !== "\n")
      return { line: line + physical, end };
    line += physical.slice(0, -1);
    at = end + 2;
  }
}

/** Whether a here-document body line is its closing line. */
function closes(line: string, { word, tabs }: Heredoc): boolean {
  return (tabs ? line.replace(/^\t+/, "") : line) === word;
}

/**
 * A here-document operator at `i`, recorded on the frame; the last position
 * it read, if one is there. A here-string (`<<<`) is read whole and opens
 * none, and neither does an operator no later line closes (an arithmetic
 * shift, a word the shell would read differently), so a misreading never
 * hides the rest of the file.
 */
function heredocStart(
  text: string,
  i: number,
  stack: Frame[],
): number | undefined {
  if (text.startsWith("<<<", i)) return i + 2;
  const op = /<<(-?)[ \t]*/y;
  op.lastIndex = i;
  const found = op.exec(text);
  const frame = stack[stack.length - 1];
  if (found === null || frame === undefined) return undefined;
  const delimiter = shellWord(text, op.lastIndex);
  if (delimiter === undefined) return undefined;
  const doc = {
    word: delimiter.word,
    tabs: found[1] === "-",
    quoted: delimiter.quoted,
  };
  let closed = false;
  for (let at = lineEnd(text, i) + 2; at < text.length && !closed; ) {
    const { line, end } = bodyLine(text, at, doc);
    closed = closes(line, doc);
    at = end + 2;
  }
  if (!closed) return undefined;
  frame.heredocs = [...(frame.heredocs ?? []), doc];
  return delimiter.end - 1;
}

/**
 * The bodies of the here-documents opened on the line ending at `i`: a
 * quoted one's skipped as text, an unquoted one's entered as a `body` frame
 * carrying the ones after it. The last position read.
 */
function heredocBodies(
  text: string,
  i: number,
  docs: Heredoc[],
  stack: Frame[],
): number {
  let at = i;
  for (let doc = docs.shift(); doc !== undefined; doc = docs.shift()) {
    if (!doc.quoted) {
      stack.push({ kind: "body", depth: 0, doc, heredocs: docs.splice(0) });
      return at;
    }
    for (let start = at + 1; start < text.length; start = at + 1) {
      const { line, end } = bodyLine(text, start, doc);
      at = end + 1;
      if (closes(line, doc)) break;
    }
  }
  return Math.min(at, text.length);
}

/**
 * A shell step in an unquoted here-document's body: its closing logical line
 * leaves it (handing the here-documents after it to the frame below), and
 * only a substitution is code there.
 */
const shellBody: LexStep = (text, i, code, stack) => {
  const top = stack[stack.length - 1];
  if (
    top?.doc !== undefined &&
    text[i - 1] === "\n" &&
    i > (top.lineEnd ?? -1)
  ) {
    const { line, end } = bodyLine(text, i, top.doc);
    top.lineEnd = end;
    if (closes(line, top.doc)) {
      stack.pop();
      const below = stack[stack.length - 1];
      if (below !== undefined) below.heredocs = top.heredocs ?? [];
      return end;
    }
  }
  if (text[i] === "\\") return i + 1;
  return shellSubstitution(text, i, code, stack) ?? i;
};

/** A shell step inside double quotes: only a substitution is code there. */
const shellQuoted: LexStep = (text, i, code, stack) => {
  if (text[i] === "\\") return i + 1;
  if (text[i] !== '"') return shellSubstitution(text, i, code, stack) ?? i;
  stack.pop();
  return i;
};

/** A shell step on a quote, a backtick or a bracket in code. */
const shellBracket: LexStep = (text, i, code, stack) => {
  const top = stack[stack.length - 1];
  const c = text[i];
  if (c === '"') stack.push({ kind: "dq", depth: 0 });
  else if (c === "`" && top?.kind === "tick") stack.pop();
  else {
    const opened = shellSubstitution(text, i, code, stack);
    if (opened !== undefined) return opened;
    if (top?.kind === "paren") nest(c, "()", stack);
  }
  return i;
};

/** The shell steps for the frames whose text is not code but for its substitutions. */
const SHELL_TEXT: Partial<Record<Frame["kind"], LexStep>> = {
  dq: shellQuoted,
  body: shellBody,
};

/**
 * A shell or makefile step outside quotes: a `#` that starts a word comments
 * out the rest of the line, a backslash makes the next character literal, a
 * single quote has no escapes, a here-document's body is text but for the
 * substitutions of one whose delimiter is unquoted.
 */
const shellStep: LexStep = (text, i, code, stack) => {
  const top = stack[stack.length - 1];
  const inText = top === undefined ? undefined : SHELL_TEXT[top.kind];
  if (inText !== undefined) return inText(text, i, code, stack);
  const c = text[i];
  if (c === "#" && /[\s;&|()`]/.test(text[i - 1] ?? "\n"))
    return lineEnd(text, i);
  if (c === "\n" && top?.heredocs?.length)
    return heredocBodies(text, i, top.heredocs, stack);
  code[i] = true;
  if (c === "\\") return i + 1;
  if (c === "'")
    return stringEnd(text, i, c, { escapes: false, oneLine: false });
  return (
    (c === "<" ? heredocStart(text, i, stack) : undefined) ??
    shellBracket(text, i, code, stack)
  );
};

/** A JavaScript step inside a template's text: only an interpolation is code there. */
const jsTemplate: LexStep = (text, i, code, stack) => {
  if (text[i] === "\\") return i + 1;
  if (text[i] === "`") {
    stack.pop();
    return i;
  }
  if (!text.startsWith("${", i)) return i;
  code[i] = code[i + 1] = true;
  stack.push({ kind: "interp", depth: 1 });
  return i + 1;
};

/**
 * A JavaScript or TypeScript step in code: `//` and `/* … *\/` comments,
 * strings with escapes, templates. A regular-expression literal is read as
 * code, so a quote inside one can mislead it.
 */
const jsStep: LexStep = (text, i, code, stack) => {
  const top = stack[stack.length - 1];
  if (top?.kind === "template") return jsTemplate(text, i, code, stack);
  if (text.startsWith("//", i)) return lineEnd(text, i);
  if (text.startsWith("/*", i)) {
    const end = text.indexOf("*/", i + 2);
    return end === -1 ? text.length : end + 1;
  }
  const c = text[i];
  code[i] = true;
  if (c === "'" || c === '"')
    return stringEnd(text, i, c, { escapes: true, oneLine: true });
  if (c === "`") stack.push({ kind: "template", depth: 0 });
  else if (top?.kind === "interp") nest(c, "{}", stack);
  return i;
};

/** A Python step: `#` comments, strings with escapes, triple-quoted ones over several lines. */
const pythonStep: LexStep = (text, i, code) => {
  const c = text[i] ?? "";
  if (c === "#") return lineEnd(text, i);
  code[i] = true;
  if (c !== "'" && c !== '"') return i;
  const triple = text.startsWith(c.repeat(3), i);
  return stringEnd(text, i, triple ? c.repeat(3) : c, {
    escapes: true,
    oneLine: !triple,
  });
};

const LEX_STEPS: Record<Dialect, LexStep> = {
  shell: shellStep,
  js: jsStep,
  python: pythonStep,
};

/**
 * Whether a runner's text runs a file, by the path CI runs it from (without
 * a leading `./`): in a shell or makefile, as a command, after a shell or
 * runtime that runs it, or inside a command substitution; in any language,
 * as the program or script of a spawn call. The command or call must start
 * in code, read for the file's whole text in its own language. A mention
 * anywhere else (a comment, a message, an `echo`, a here-document, an
 * escaped separator, a command-shaped string, an argument list no call runs)
 * or another file of the same name is no evidence the gate runs it.
 */
function executesFile(run: RunFile, file: string): boolean {
  const path = file.replace(/^(\.\/)+/, "");
  if (path === "") return false;
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const target = `(?:\\./)?${escaped}(?![\\w.-])`;
  const quote = "[\"'`]";
  const dialect = dialectOf(run);
  const code = lex(run.text, LEX_STEPS[dialect]);
  const isCode = (at: number | undefined) =>
    at !== undefined && (code[at] ?? false);
  // A command's first word must be code; a quoted one must open in code.
  const command = new RegExp(
    `${COMMAND_START}(?:${RUNNER}\\s+)?(${quote})?(${target})`,
    "gmd",
  );
  const calls = [
    new RegExp(`${SPAWN}${quote}(?:${RUNNER}\\s+)?${target}`, "gm"),
    new RegExp(
      `${ARGV_CALL}${quote}${RUNNER}${quote}\\s*,\\s*\\[?\\s*${quote}${target}`,
      "gm",
    ),
  ];
  const found = (r: RegExp, ok: (m: RegExpExecArray) => boolean) => {
    for (let m = r.exec(run.text); m !== null; m = r.exec(run.text)) {
      if (ok(m)) return true;
      r.lastIndex = m.index + 1;
    }
    return false;
  };
  return (
    (dialect === "shell" &&
      found(
        command,
        (m) =>
          isCode(m.index) && isCode((m.indices?.[1] ?? m.indices?.[2])?.[0]),
      )) ||
    calls.some((r) => found(r, (m) => isCode(m.index)))
  );
}

/**
 * Whether the gate covers one CI command: the same command, a file the
 * gate's own files run, or a package script whose every
 * check the gate runs.
 */
function gateCovers(
  gate: GateRun,
  key: RunKey,
  scripts: Record<string, string>,
  depth = 0,
): boolean {
  if (gate.keys.has(key.key)) return true;
  if (
    key.files.length > 0 &&
    key.files.every((f) => gate.texts.some((run) => executesFile(run, f)))
  )
    return true;
  const body = key.script === undefined ? undefined : scripts[key.script];
  if (body === undefined || depth > 0) return false;
  const checks = lineKeys(body, scripts)?.filter((k) => !k.setup);
  return (
    checks !== undefined &&
    checks.length > 0 &&
    checks.every((k) => gateCovers(gate, k, scripts, depth + 1))
  );
}

/**
 * The CI jobs to compare the gate with: those behind the required checks and
 * the jobs they need, or, when those are unknown or match no job (and no
 * unread workflow could hold them), those pull requests trigger.
 */
function comparedJobs(
  jobs: CiJob[],
  required: string[],
  hasUnread: boolean,
): { jobs: CiJob[]; basis: string; unresolvedRequired: string[] } {
  const behind = jobs.filter((job) =>
    required.some((check) => reportsCheck(job, check)),
  );
  // A required job that only gathers others' results stands for the jobs it needs.
  for (let i = 0; i < behind.length; i++)
    for (const id of behind[i]?.needs ?? []) {
      const needed = jobs.find(
        (j) => j.file === behind[i]?.file && j.id === id,
      );
      if (needed !== undefined && !behind.includes(needed)) behind.push(needed);
    }
  const unmatched = required.filter(
    (check) => !behind.some((job) => reportsCheck(job, check)),
  );
  if (behind.length > 0)
    return {
      jobs: behind,
      basis: "the jobs behind the required checks",
      unresolvedRequired: hasUnread ? unmatched : [],
    };
  if (required.length > 0 && hasUnread)
    return {
      jobs: [],
      basis: "the jobs behind the required checks",
      unresolvedRequired: unmatched,
    };
  return {
    jobs: jobs.filter((job) => job.pullRequest),
    basis: "the jobs pull requests run",
    unresolvedRequired: [],
  };
}

/**
 * Environment variable names CI sets for a covered command that `gates.command`
 * is not proven to set identically.
 */
function envDifference(
  lineEnv: string[],
  key: RunKey,
  gate: GateRun,
): string[] {
  const diff = new Set(lineEnv);
  if (key.inlineEnv.length > 0) {
    const gateEnvs = gate.keyEnvs.get(key.key) ?? [];
    const matched = gateEnvs.some((set) =>
      key.inlineEnv.every((entry) => set.has(entry)),
    );
    if (!matched)
      for (const entry of key.inlineEnv) {
        const name = ASSIGNMENT.exec(entry)?.[1];
        if (name !== undefined) diff.add(name);
      }
  }
  return [...diff];
}

/** Record an uncovered CI command if its key is not already recorded. */
function recordMissing(
  jobLabel: string,
  line: string,
  lineEnv: string[],
  key: RunKey,
  missing: Map<string, string>,
): void {
  if (missing.has(key.key)) return;
  const withEnv = lineEnv.length === 0 ? "" : ` with ${lineEnv.join(", ")} set`;
  missing.set(key.key, `\`${line}\`${withEnv} (${jobLabel})`);
}

/** Record environment variable differences for a covered CI command. */
function recordEnvDiff(
  jobLabel: string,
  diff: string[],
  envDiffs: Map<string, Set<string>>,
): void {
  if (diff.length === 0) return;
  const set = envDiffs.get(jobLabel) ?? new Set<string>();
  for (const name of diff) set.add(name);
  envDiffs.set(jobLabel, set);
}

/** Record uncovered commands or environment differences for one CI line. */
function compareLineToGate(
  jobLabel: string,
  line: string,
  lineEnv: string[],
  gate: GateRun,
  scripts: Record<string, string>,
  missing: Map<string, string>,
  envDiffs: Map<string, Set<string>>,
): void {
  for (const key of lineKeys(line, scripts) ?? []) {
    if (key.setup) continue;
    if (!gateCovers(gate, key, scripts))
      recordMissing(jobLabel, line, lineEnv, key, missing);
    else recordEnvDiff(jobLabel, envDifference(lineEnv, key, gate), envDiffs);
  }
}

/**
 * Compare CI jobs against `gate`: return uncovered commands and per-job
 * environment differences on covered commands.
 */
function compareJobsToGate(
  jobs: CiJob[],
  gate: GateRun,
  scripts: Record<string, string>,
): { missing: Map<string, string>; envDiffs: Map<string, Set<string>> } {
  const missing = new Map<string, string>();
  const envDiffs = new Map<string, Set<string>>();
  for (const job of jobs) {
    const jobLabel = `${job.file}, job ${job.id}`;
    for (const { text, env } of job.commands)
      compareLineToGate(jobLabel, text, env, gate, scripts, missing, envDiffs);
  }
  return { missing, envDiffs };
}

/** Unchecked-detail phrases for unread steps, workflows, scope, and environment differences. */
function uncheckedDetails(
  jobs: CiJob[],
  scripts: Record<string, string>,
  unreadWorkflows: { file: string; reason: string }[],
  unresolvedRequired: string[],
  envDiffs: Map<string, Set<string>>,
): string[] {
  const unread = jobs.filter(
    (job) =>
      job.unread > 0 ||
      job.commands.some(({ text }) => lineKeys(text, scripts) === null),
  );
  const details: string[] = [];
  if (unread.length > 0)
    details.push(
      `${unread.map((job) => `${job.file}, job ${job.id}`).join("; ")} ${unread.length === 1 ? "has" : "have"} \`run\` steps this comparison does not read (a compound command, a here-document or a change of folder, a redirection or an expression, another folder or shell, or a malformed step)`,
    );
  for (const { file, reason } of unreadWorkflows)
    details.push(`${file} ${reason}`);
  if (unresolvedRequired.length > 0)
    details.push(
      `required check${unresolvedRequired.length === 1 ? "" : "s"} ${unresolvedRequired.join(", ")} could not be matched while workflows or jobs remain unread`,
    );
  for (const [jobLabel, names] of envDiffs)
    details.push(
      `${jobLabel} runs covered commands with ${[...names].join(", ")} set`,
    );
  return details;
}

/**
 * Commands CI runs on a pull request that the gate command does not appear
 * to: a heuristic on command text, so it is a suggestion. The gate command
 * and each package script it runs, one level deep, are compared with the
 * `run` steps of the CI jobs, setup and install steps left out.
 */
export function gateCiFindings(
  config: Config,
  root: string,
  files: string[],
  forgeRequired: Set<string> | null,
): Finding[] {
  const command = at(config, "gates.command");
  if (typeof command !== "string" || command.trim() === "") return [];
  const scripts = packageScripts(root) ?? {};
  const declared = at(config, "ci.required_checks");
  const required = Array.isArray(declared)
    ? texts(declared)
    : [...(forgeRequired ?? [])];
  const read = ciJobs(root, files);
  const { jobs, basis, unresolvedRequired } = comparedJobs(
    read.jobs,
    required,
    read.unread.length > 0,
  );
  const { missing, envDiffs } = compareJobsToGate(
    jobs,
    gateRun(command, scripts, root),
    scripts,
  );
  const details = uncheckedDetails(
    jobs,
    scripts,
    read.unread,
    unresolvedRequired,
    envDiffs,
  );
  const unchecked: Finding[] =
    details.length === 0
      ? []
      : [
          {
            id: "unchecked:gates.command:ci",
            severity: "info",
            message: `${details.join("; ")}, so whether gates.command runs what they run is unchecked`,
          },
        ];
  if (missing.size === 0) return unchecked;
  const shown = [...missing.values()].slice(0, 5);
  const more = missing.size > 5 ? ` and ${missing.size - 5} more` : "";
  return [
    ...unchecked,
    {
      id: "suggestion:gates.command:ci",
      severity: "suggestion",
      message: `CI runs commands gates.command does not appear to: ${shown.join(", ")}${more}. This compares command text in ${basis} with gates.command and the package scripts it runs, one level deep, so a check the gate runs another way may be listed. Add what is missing to the gate command so a local run catches what CI does, or decline this finding if it runs in CI only on purpose`,
    },
  ];
}
