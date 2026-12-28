/**
 * The jobs of a repository's GitHub Actions workflows, as the detector and
 * the skills that compare a gate command with CI read them: each job's file,
 * id and check name, whether a pull request runs it, the jobs it waits for,
 * and the command lines of its `run` steps that run at the repository's root
 * in a POSIX shell, each with the environment variables exported for it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isMapping as isRecord } from "../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { load } from "../../../../../plugin/shared/yaml.ts";
import {
  ASSIGNMENT,
  beforeComment,
  scan,
  withoutAssignments,
} from "./command-line.ts";
import { texts } from "./read.ts";

/** GitHub Actions workflows. */
const GITHUB_WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/** A valid POSIX shell variable identifier. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** An `export` operand: `NAME`, `NAME=value`, or Bash `NAME+=value`. */
const EXPORT_OPERAND = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|$)/;

/** A CI job: where it is, the name its check run takes, and the commands its steps run. */
export interface CiJob {
  file: string;
  id: string;
  name: string;
  pullRequest: boolean;
  /** The ids of the jobs it waits for. */
  needs: string[];
  commands: CiLine[];
  /** The `run` or malformed steps not read: their lines are not each a command run at the root. */
  unread: number;
}

/**
 * One command segment of a `run` step, with the environment variables the
 * workflow, job, step, or earlier exported shell state sets for it: what the
 * command runs reads them, and a configuration value repeating the command
 * alone would not set them.
 */
export interface CiLine {
  text: string;
  env: string[];
}

/** A workflow or job whose structure could not be read. */
interface CiUnread {
  file: string;
  /** What about the workflow could not be read, as a sanitized public phrase. */
  reason: string;
}

/** The jobs of a repository's workflows and the workflows or jobs left unread. */
interface CiJobs {
  jobs: CiJob[];
  unread: CiUnread[];
}

/** Whether a workflow's `on` trigger has a valid GitHub Actions shape. */
function readableTrigger(on: unknown): boolean {
  if (typeof on === "string") return on.trim() !== "";
  if (Array.isArray(on))
    return on.length > 0 && on.every((e) => typeof e === "string" && e !== "");
  return isRecord(on) && Object.keys(on).length > 0;
}

/** Whether a workflow's `on` names a pull-request event. */
function onPullRequest(on: unknown): boolean {
  const events = ["pull_request", "pull_request_target"];
  if (typeof on === "string") return events.includes(on);
  if (Array.isArray(on)) return on.some((e) => events.includes(e));
  return isRecord(on) && events.some((e) => Object.hasOwn(on, e));
}

/** Shell words that open or close a compound command, which spans lines. */
const COMPOUND =
  /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|select|function|\{|\}|\(|\))(\s|;|$)/;

/**
 * Text that may open a here-document or change folder: `<<` anywhere, or
 * `cd`, `pushd` or `popd` as a word anywhere. Matched on the raw line,
 * comments included and quote marks and backslashes removed (`c'd'` and
 * `c\d` run `cd`), so it can only over-read.
 */
const NOT_AT_ROOT = /<<|(^|[^\w./-])(cd|pushd|popd)(?![\w./-])/;

/** Whether a line may open a here-document or change folder, in any quoting. */
function notAtRoot(line: string): boolean {
  return NOT_AT_ROOT.test(line.replace(/['"\\]/g, ""));
}

/** Consume one single- or double-quoted span starting at `start`; null if multiline or unclosed. */
function readQuotedSpan(
  run: string,
  start: number,
  quote: "'" | '"',
): { text: string; end: number } | null {
  for (let i = start + 1; i < run.length; i++) {
    const ch = run[i] ?? "";
    if (ch === "\n" || ch === "\r") return null;
    if (quote === '"' && ch === "\\") {
      const next = run[i + 1];
      if (next === undefined || next === "\n" || next === "\r") return null;
      i++;
      continue;
    }
    if (ch === quote) return { text: run.slice(start, i + 1), end: i };
  }
  return null;
}

/** Length of a backslash-newline continuation at `i`, or -1 if none. */
function continuationEnd(run: string, i: number): number {
  if (run[i + 1] === "\n") return i + 2;
  if (run[i + 1] === "\r" && run[i + 2] === "\n") return i + 3;
  return -1;
}

/** Consume a backslash continuation or escape at `i`, returning updated line state. */
function readBackslash(
  run: string,
  i: number,
  current: string,
): { current: string; next: number; wordStart: boolean } {
  const nl = continuationEnd(run, i);
  if (nl === -1)
    return {
      current: current + run.slice(i, i + 2),
      next: i + 1,
      wordStart: false,
    };
  let next = nl;
  while (run[next] === " " || run[next] === "\t") next++;
  const hadSpace = /[ \t]$/.test(current) || next > nl;
  return {
    current: current.replace(/[ \t]+$/, "") + (hadSpace ? " " : ""),
    next: next - 1,
    wordStart: hadSpace,
  };
}

/** Consume one character (or span) of a `run` block into `state`; false on multiline/unclosed quote. */
function stepRunBlock(
  run: string,
  i: number,
  state: { lines: string[]; current: string; wordStart: boolean },
): number | null {
  const ch = run[i] ?? "";
  if (ch === "'" || ch === '"') {
    const span = readQuotedSpan(run, i, ch);
    if (span === null) return null;
    state.current += span.text;
    state.wordStart = false;
    return span.end;
  }
  if (ch === "\\") {
    const stepped = readBackslash(run, i, state.current);
    state.current = stepped.current;
    state.wordStart = stepped.wordStart;
    return stepped.next;
  }
  if (ch === "\n") {
    const trimmed = state.current.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) state.lines.push(trimmed);
    state.current = "";
    state.wordStart = true;
    return i;
  }
  if (ch === "#" && state.wordStart) {
    const nl = run.indexOf("\n", i);
    const end = nl === -1 ? run.length : nl;
    state.current += run.slice(i, end);
    return end - 1;
  }
  if (ch !== "\r") {
    state.current += ch;
    state.wordStart = /\s|[;|&]/.test(ch);
  }
  return i;
}

/**
 * Split a `run` block into logical lines while tracking quote state.
 * Multiline quoted strings and unclosed quotes return null so inner lines are
 * never mistaken for shell commands or exports. Unquoted backslash-newline
 * continuations are joined; comments are kept verbatim (without opening
 * quotes inside them) so {@link notAtRoot} still inspects them.
 */
function splitRunLines(run: string): string[] | null {
  const state = { lines: [] as string[], current: "", wordStart: true };
  for (let i = 0; i < run.length; i++) {
    const next = stepRunBlock(run, i, state);
    if (next === null) return null;
    i = next;
  }
  const trimmed = state.current.trim();
  if (trimmed !== "" && !trimmed.startsWith("#")) state.lines.push(trimmed);
  return state.lines;
}

/** Parse one `command` or `builtin` prefix's options; returns operand start index or status. */
function dispatchPrefixEnd(
  head: "command" | "builtin",
  words: string[],
): number | "query" | "unknown" {
  let i = 1;
  while (i < words.length) {
    const arg = words[i] ?? "";
    if (arg === "--") return i + 1;
    if (!arg.startsWith("-") || arg === "-") return i;
    if (head === "builtin") return "unknown";
    if (/[vV]/.test(arg.slice(1))) return "query";
    if (!/^-[p]+$/.test(arg)) return "unknown";
    i++;
  }
  return i;
}

/**
 * Unwrap `command` and `builtin` prefixes when they dispatch a command or
 * builtin. Returns `"query"` for `command -v`/`-V` (which inspects without
 * executing), `"unknown"` for an unrecognized flag, or the remaining words.
 */
function unwrapDispatch(words: string[]): string[] | "query" | "unknown" {
  let rest = words;
  while (rest[0] === "command" || rest[0] === "builtin") {
    const next = dispatchPrefixEnd(rest[0], rest);
    if (typeof next === "string") return next;
    rest = rest.slice(next);
  }
  return rest;
}

/** Whether `arg` is a `set` option flag (`-x` / `+x`) rather than an operand or `--`. */
function isSetOption(arg: string): boolean {
  return (
    arg.length > 1 &&
    arg !== "--" &&
    (arg.startsWith("-") || arg.startsWith("+"))
  );
}

/** Whether a `set` invocation touches the `allexport` (`-a`/`+a`) option. */
function touchesAllexport(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!isSetOption(arg)) return false;
    const flags = arg.slice(1);
    if (flags.includes("a")) return true;
    if (!flags.includes("o")) continue;
    if (args[i + 1] === "allexport") return true;
    i++;
  }
  return false;
}

/**
 * Parse short flags of a shell builtin (`export`, `unset`) against `allowed`.
 * Returns the seen flags and remaining operands, or null on an unknown flag.
 */
function parseShortFlags(
  args: string[],
  allowed: string,
): { flags: string[]; operands: string[] } | null {
  const flags: string[] = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    for (const flag of arg.slice(1)) {
      if (!allowed.includes(flag)) return null;
      flags.push(flag);
    }
    i++;
  }
  return { flags, operands: args.slice(i) };
}

/** Apply an `export` builtin to `exported` and `shellVars`; false when unmodeled. */
function applyExport(
  args: string[],
  exported: Set<string>,
  shellVars: Set<string>,
): boolean {
  const parsed = parseShortFlags(args, "np");
  if (parsed === null) return false;
  const unexport = parsed.flags.includes("n");
  for (const operand of parsed.operands) {
    const name = EXPORT_OPERAND.exec(operand)?.[1];
    if (name === undefined) return false;
    if (unexport) exported.delete(name);
    else {
      exported.add(name);
      shellVars.add(name);
    }
  }
  return true;
}

/** Apply an `unset` builtin to `exported` and `shellVars`; false when unmodeled. */
function applyUnset(
  args: string[],
  exported: Set<string>,
  shellVars: Set<string>,
): boolean {
  const parsed = parseShortFlags(args, "fv");
  if (parsed === null) return false;
  let functionsOnly = false;
  for (const flag of parsed.flags) functionsOnly = flag === "f";
  if (functionsOnly) return true;
  for (const operand of parsed.operands) {
    if (!IDENTIFIER.test(operand)) return false;
    exported.delete(operand);
    shellVars.delete(operand);
  }
  return true;
}

/** Builtins whose execution can alter shell environment or control flow outside this model. */
const UNMODELED_STATE_BUILTINS = new Set([
  "eval",
  "source",
  ".",
  "shopt",
  "declare",
  "typeset",
]);

/** Record standalone shell assignments (`NAME=value` / `NAME+=value`) into `shellVars`. */
function applyStandaloneAssignments(
  segment: string[],
  shellVars: Set<string>,
  inPipeline: boolean,
  conditional: boolean,
): "state" | "unread" {
  if (inPipeline) return "state";
  if (conditional) return "unread";
  for (const word of segment) {
    const name = ASSIGNMENT.exec(word)?.[1];
    if (name === undefined) return "unread";
    shellVars.add(name);
  }
  return "state";
}

/** Apply a dispatched builtin (`export`, `unset`, `set`, or unmodeled state builtin). */
function applyBuiltinState(
  head: string,
  args: string[],
  exported: Set<string>,
  shellVars: Set<string>,
  inPipeline: boolean,
  conditional: boolean,
  hasPrefix: boolean,
): "command" | "state" | "unread" {
  if (UNMODELED_STATE_BUILTINS.has(head)) return "unread";
  if (head === "set")
    return !inPipeline && touchesAllexport(args) ? "unread" : "command";
  if (head !== "export" && head !== "unset") return "command";
  if (inPipeline) return "command";
  if (conditional || hasPrefix) return "unread";
  const ok =
    head === "export"
      ? applyExport(args, exported, shellVars)
      : applyUnset(args, exported, shellVars);
  return ok ? "state" : "unread";
}

/**
 * Update the shell's `exported` and `shellVars` sets for one segment.
 * Returns `"unread"` when the segment's state effect is outside the modeled
 * subset, `"state"` when it only updated shell variables, or `"command"` when
 * it runs a command that callers should see.
 */
function trackSegmentState(
  segment: string[],
  exported: Set<string>,
  shellVars: Set<string>,
  inPipeline: boolean,
  conditional: boolean,
): "command" | "state" | "unread" {
  const words = withoutAssignments(segment);
  if (words.length === 0 && segment.length > 0)
    return applyStandaloneAssignments(
      segment,
      shellVars,
      inPipeline,
      conditional,
    );
  const dispatched = unwrapDispatch(words);
  if (dispatched === "query") return "command";
  if (dispatched === "unknown") return "unread";
  const [head, ...args] = dispatched;
  if (head === undefined) return "state";
  return applyBuiltinState(
    head,
    args,
    exported,
    shellVars,
    inPipeline,
    conditional,
    words.length < segment.length,
  );
}

/** Scan one logical line, updating `exported`/`shellVars` and appending emitted commands. */
function appendLineSegments(
  line: string,
  exported: Set<string>,
  shellVars: Set<string>,
  emitted: CiLine[],
): boolean {
  const scanned = scan(beforeComment(line));
  if (scanned.syntax !== null || scanned.requoted) return false;
  for (const part of scanned.parts) {
    const inPipeline = part.before === "|" || part.after === "|";
    const conditional = part.before === "&&" || part.before === "||";
    const outcome = trackSegmentState(
      part.words,
      exported,
      shellVars,
      inPipeline,
      conditional,
    );
    if (outcome === "unread") return false;
    if (outcome === "command")
      emitted.push({ text: part.raw, env: [...exported] });
  }
  return true;
}

/**
 * The command segments of a `run` block: continuations joined, blanks and
 * comments dropped; null when the block is not read. A block is read only
 * when its lines are each a command run at the repository's root without
 * multiline quotes, compound commands, here-documents, directory changes, or
 * unmodeled shell-state mutations. Each emitted segment carries the exported
 * environment active at the moment that segment runs.
 */
function runLines(run: string, inherited: string[]): CiLine[] | null {
  const lines = splitRunLines(run);
  if (lines === null) return null;
  if (lines.some((line) => COMPOUND.test(line) || notAtRoot(line))) return null;
  const exported = new Set(inherited);
  const shellVars = new Set<string>();
  const emitted: CiLine[] = [];
  for (const line of lines)
    if (!appendLineSegments(line, exported, shellVars, emitted)) return null;
  return emitted;
}

/** The names of the environment variables an `env` setting sets; an expression sets ones unknown. */
function envNames(env: unknown): string[] {
  if (env === undefined || env === null) return [];
  return isRecord(env) ? Object.keys(env) : ["(an expression)"];
}

/**
 * Whether `defaults` makes `run` steps start in another folder or another
 * shell, where the repository's root scripts do not say what a command runs.
 */
function runsElsewhere(defaults: unknown): boolean {
  const run = isRecord(defaults) ? defaults.run : undefined;
  return (
    isRecord(run) &&
    (run["working-directory"] !== undefined || !shellLike(run.shell))
  );
}

/** Whether a step's `shell` is a POSIX shell, or unset. */
function shellLike(shell: unknown): boolean {
  return (
    shell === undefined ||
    (typeof shell === "string" && /^(bash|sh)\b/.test(shell))
  );
}

/**
 * The command segments of a `run` step that runs at the root in a POSIX shell,
 * each with the environment `inherited` from its workflow and job and the
 * step's own; `[]` for a valid `uses` action step; null for a malformed step
 * or a `run` step that is not read (another folder or shell, or a block
 * {@link runLines} does not read).
 */
function stepLines(
  step: unknown,
  inherited: string[],
  away: boolean,
): CiLine[] | null {
  if (!isRecord(step)) return null;
  const hasRun = Object.hasOwn(step, "run");
  const hasUses = Object.hasOwn(step, "uses");
  if (hasRun && hasUses) return null;
  if (hasRun) {
    if (typeof step.run !== "string") return null;
    if (
      away ||
      step["working-directory"] !== undefined ||
      !shellLike(step.shell)
    )
      return null;
    const env = [...new Set([...inherited, ...envNames(step.env)])];
    return runLines(step.run, env);
  }
  if (hasUses)
    return typeof step.uses === "string" && step.uses.trim() !== "" ? [] : null;
  return null;
}

/** A sanitized public reason for a workflow file read failure. */
function readErrorReason(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code: unknown }).code
      : undefined;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
    ? `could not be read (${code})`
    : "could not be read";
}

/** A non-negative integer property of `record`, or null. */
function nonNegativeInt(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

/** A sanitized public reason for a YAML parse failure (position only, no raw input). */
function parseErrorReason(error: unknown): string {
  const mark =
    typeof error === "object" && error !== null && "mark" in error
      ? (error as { mark: unknown }).mark
      : undefined;
  if (!isRecord(mark)) return "could not be parsed";
  const line = nonNegativeInt(mark, "line");
  if (line === null) return "could not be parsed";
  const column = nonNegativeInt(mark, "column");
  return column === null
    ? `could not be parsed (line ${line + 1})`
    : `could not be parsed (line ${line + 1}, column ${column + 1})`;
}

/** The jobs of the repository's GitHub Actions workflows, and what could not be read. */
export function ciJobs(root: string, files: string[]): CiJobs {
  const jobs: CiJob[] = [];
  const unread: CiUnread[] = [];
  for (const file of files.filter((f) => GITHUB_WORKFLOW.test(f))) {
    let source: string;
    try {
      source = readFileSync(join(root, file), "utf8");
    } catch (error) {
      swallow(error, `${file} cannot be read: its jobs are not compared`);
      unread.push({ file, reason: readErrorReason(error) });
      continue;
    }
    let doc: unknown;
    try {
      doc = load(source);
    } catch (error) {
      swallow(error, `${file} does not parse: its jobs are not compared`);
      unread.push({ file, reason: parseErrorReason(error) });
      continue;
    }
    const read = workflowJobs(file, doc);
    jobs.push(...read.jobs);
    unread.push(...read.unread);
  }
  return { jobs, unread };
}

/** Read one job entry of a workflow, returning either a {@link CiJob} or an unread reason. */
function readJob(
  file: string,
  id: string,
  job: unknown,
  pullRequest: boolean,
  elsewhere: boolean,
  workflowEnv: string[],
): { job?: CiJob; unread?: CiUnread } {
  if (!isRecord(job))
    return { unread: { file, reason: `has a malformed job \`${id}\`` } };
  const name = typeof job.name === "string" ? job.name : id;
  const needs = typeof job.needs === "string" ? [job.needs] : texts(job.needs);
  if (Object.hasOwn(job, "uses")) {
    if (
      typeof job.uses !== "string" ||
      job.uses.trim() === "" ||
      Object.hasOwn(job, "steps") ||
      Object.hasOwn(job, "runs-on")
    )
      return {
        unread: {
          file,
          reason: `has a malformed job \`${id}\`: invalid reusable workflow call`,
        },
      };
    return {
      job: { file, id, name, pullRequest, needs, commands: [], unread: 0 },
    };
  }
  if (!Object.hasOwn(job, "steps"))
    return {
      unread: {
        file,
        reason: `has a malformed job \`${id}\`: missing \`steps\``,
      },
    };
  if (!Array.isArray(job.steps))
    return {
      unread: {
        file,
        reason: `has a malformed job \`${id}\`: its \`steps\` are not a list`,
      },
    };
  if (job.steps.length === 0)
    return {
      unread: {
        file,
        reason: `has a malformed job \`${id}\`: its \`steps\` list is empty`,
      },
    };
  const away = elsewhere || runsElsewhere(job.defaults);
  const env = [...workflowEnv, ...envNames(job.env)];
  const read = job.steps.map((step) => stepLines(step, env, away));
  return {
    job: {
      file,
      id,
      name,
      pullRequest,
      needs,
      commands: read.flatMap((lines) => lines ?? []),
      unread: read.filter((lines) => lines === null).length,
    },
  };
}

/** The jobs of one parsed workflow, and what about it could not be read. */
function workflowJobs(file: string, doc: unknown): CiJobs {
  if (!isRecord(doc))
    return {
      jobs: [],
      unread: [{ file, reason: "could not be read as a workflow mapping" }],
    };
  if (!readableTrigger(doc.on))
    return {
      jobs: [],
      unread: [{ file, reason: "has no readable `on` trigger" }],
    };
  if (!isRecord(doc.jobs))
    return {
      jobs: [],
      unread: [{ file, reason: "has no readable `jobs` mapping" }],
    };
  const entries = Object.entries(doc.jobs);
  if (entries.length === 0)
    return {
      jobs: [],
      unread: [{ file, reason: "has an empty `jobs` mapping" }],
    };
  const pullRequest = onPullRequest(doc.on);
  const elsewhere = runsElsewhere(doc.defaults);
  const workflowEnv = envNames(doc.env);
  const jobs: CiJob[] = [];
  const unread: CiUnread[] = [];
  for (const [id, job] of entries) {
    const parsed = readJob(file, id, job, pullRequest, elsewhere, workflowEnv);
    if (parsed.job !== undefined) jobs.push(parsed.job);
    if (parsed.unread !== undefined) unread.push(parsed.unread);
  }
  return { jobs, unread };
}
