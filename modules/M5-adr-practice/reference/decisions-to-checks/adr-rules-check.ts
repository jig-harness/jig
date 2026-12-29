#!/usr/bin/env bun
// Interpret the small pattern_rules catalog without YAML scalar coercion.
// Fails closed on a catalog it cannot read or that has no usable rules, and on
// a named file that does not exist unless the change deletes it.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { couldNotCheck } from "../../../../lib/findings.ts";

interface Rule {
  id: string;
  severity?: string | undefined;
  pattern: string;
  follow_check: string;
  exclude: string;
  message: string;
}

class Unreadable extends Error {}

const SEVERITIES = new Set(["critical", "warning", "info"]);
/** Rule fields the interpreter and the catalog template accept. */
const KNOWN_FIELDS = new Set([
  "id",
  "adr",
  "name",
  "tier",
  "severity",
  "pattern",
  "follow_check",
  "exclude",
  "message",
  "fix_hint",
  "detector",
  "implementation",
]);
const knownField = (key: string) =>
  KNOWN_FIELDS.has(key) || (key.startsWith("pattern_") && key.length > 8);
/** The fields the line checker reads; the rest are carried as metadata. */
const READ_FIELDS = new Set([
  "severity",
  "pattern",
  "follow_check",
  "exclude",
  "message",
]);
const stripQuote = (value: string) =>
  value.replace(/^[^:]*:\s*/, "").replace(/^["']|["']\s*$/g, "");
/** The raw text after a field's colon. */
const rawValue = (line: string) => line.replace(/^[^:]*:\s*/, "").trimEnd();

interface ParseState {
  rules: Rule[];
  ids: Set<string>;
  inRules: boolean;
  sawSection: boolean;
  rule?: Rule | undefined;
  seen: Set<string>;
}

function finishRule(state: ParseState): void {
  const rule = state.rule;
  if (!rule) return;
  if (!rule.pattern) throw new Unreadable(`rule ${rule.id} has no \`pattern\``);
  if (rule.severity === undefined) rule.severity = "warning";
  else if (!SEVERITIES.has(rule.severity))
    throw new Unreadable(
      `rule ${rule.id} has unknown severity \`${rule.severity}\` (want critical, warning or info)`,
    );
  if (state.ids.has(rule.id))
    throw new Unreadable(`rule id ${rule.id} appears more than once`);
  state.ids.add(rule.id);
  state.rules.push(rule);
  state.rule = undefined;
}

const REGEX_FIELDS = new Set(["pattern", "follow_check"]);
const isBlockScalar = (raw: string) =>
  /^[|>](?:[+-]?\d*|\d*[+-]?)(?:\s+#.*)?$/.test(raw);
/** Unquoted YAML null or comment-only value (YAML reads both as null). */
const isNullOrComment = (raw: string) => /^(?:#.*|null|Null|NULL|~)$/.test(raw);

/** Whether an unquoted regex-field value is a single bracketed expression
 * (`[]`, `[console]`, `[x, y]`, `['x']`, `[[x], [y]]`) that YAML reads as a
 * flow sequence rather than a scalar; quote such a character class (`'[a-z]'`).
 * Unquoted regexes with text after `]` (`[[:space:]]foo`, `[A-Z]+`, `[A-Z][a-z]`)
 * have bracket depth return to 0 before the end and stay accepted. */
function isFlowSequence(raw: string): boolean {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return false;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "[") depth++;
    else if (raw[i] === "]") {
      depth--;
      if (depth === 0) return i === raw.length - 1;
    }
  }
  return false;
}

/** Validate and normalize a one-line YAML flow list for `exclude`. */
function parseExclude(raw: string, number: number): string {
  if (!/^\[[\s\S]*\]$/.test(raw))
    throw new Unreadable(
      `field \`exclude\` at line ${number} must be a one-line flow list such as ['**/*.test.*'], not \`${raw}\``,
    );
  const inner = raw.slice(1, -1).trim();
  if (!inner) return "";
  const items: string[] = [];
  for (const part of inner.split(",")) {
    const item = part.trim();
    if (!item)
      throw new Unreadable(
        `field \`exclude\` at line ${number} has an empty entry`,
      );
    const quoted = item.match(/^(["'])(.*)\1$/);
    if (quoted) {
      const value = (quoted[2] ?? "").trim();
      if (!value)
        throw new Unreadable(
          `field \`exclude\` at line ${number} has an empty entry`,
        );
      items.push(value.replace(/\s/g, ""));
      continue;
    }
    if (/(?:^[[{|\]>])|["'\s]/.test(item))
      throw new Unreadable(
        `field \`exclude\` at line ${number} has an unreadable entry \`${item}\``,
      );
    items.push(item);
  }
  return items.join(",");
}

/** A value the line checker reads must be a one-line scalar: an unquoted
 * flow collection or block-scalar marker would mean something else to YAML.
 * `exclude` alone is a one-line flow list; regex fields allow unquoted
 * character classes starting with `[`. */
function fieldValue(key: string, line: string, number: number): string {
  const raw = rawValue(line);
  if (key === "exclude") return parseExclude(raw, number);
  if (isNullOrComment(raw))
    throw new Unreadable(
      `field \`${key}\` at line ${number} has no value (\`${raw}\` is YAML null/comment; quote it if literal)`,
    );
  if (isBlockScalar(raw) || raw.startsWith("{"))
    throw new Unreadable(
      `field \`${key}\` at line ${number} must be a one-line value, not \`${raw}\``,
    );
  if (REGEX_FIELDS.has(key) ? isFlowSequence(raw) : raw.startsWith("["))
    throw new Unreadable(
      `field \`${key}\` at line ${number} looks like a YAML flow list (\`${raw}\`); quote it if it is a literal pattern`,
    );
  return stripQuote(line);
}

function openRule(state: ParseState, line: string, number: number): void {
  finishRule(state);
  const id = fieldValue("id", line, number).trim();
  if (!id)
    throw new Unreadable(
      `pattern_rules entry at line ${number} has an empty id`,
    );
  state.rule = {
    id,
    severity: undefined,
    pattern: "",
    follow_check: "",
    exclude: "",
    message: "",
  };
  state.seen = new Set(["id"]);
}

function ruleField(state: ParseState, line: string, number: number): void {
  const rule = state.rule;
  if (!rule)
    throw new Unreadable(
      `line ${number} in pattern_rules is outside a rule (a rule opens with \`- id:\`)`,
    );
  const field = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/);
  if (!field)
    throw new Unreadable(
      `rule ${rule.id} has a line the checker cannot read at line ${number} (want an unquoted \`field: value\`)`,
    );
  const key = field[1] as string;
  if (!knownField(key))
    throw new Unreadable(
      `rule ${rule.id} has unknown field \`${key}\` at line ${number}`,
    );
  if (state.seen.has(key))
    throw new Unreadable(
      `rule ${rule.id} repeats field \`${key}\` at line ${number}`,
    );
  state.seen.add(key);
  if (READ_FIELDS.has(key))
    rule[key as Exclude<keyof Rule, "id">] = fieldValue(key, line, number);
  else if (isBlockScalar(rawValue(line)))
    throw new Unreadable(
      `field \`${key}\` at line ${number} must be a one-line value, not \`${rawValue(line)}\``,
    );
}

function sectionHeader(state: ParseState, line: string, number: number) {
  finishRule(state);
  if (state.sawSection)
    throw new Unreadable(`a second \`pattern_rules\` list at line ${number}`);
  if (!/^pattern_rules\s*:\s*(?:#.*)?$/.test(line))
    throw new Unreadable(
      `\`pattern_rules\` at line ${number} must open a block list (nothing after the colon)`,
    );
  state.sawSection = true;
  state.inRules = true;
}

function parseLine(state: ParseState, line: string, number: number): void {
  if (/^pattern_rules\s*:/.test(line)) {
    sectionHeader(state, line, number);
    return;
  }
  if (state.inRules && /^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(line)) {
    finishRule(state);
    state.inRules = false;
  }
  if (!state.inRules || !line.trim() || /^\s*#/.test(line)) return;
  if (/^\s+-\s*id\s*:/.test(line)) {
    openRule(state, line, number);
    return;
  }
  if (/^\s+-\s+/.test(line))
    throw new Unreadable(
      `pattern_rules entry at line ${number} must open with \`- id:\``,
    );
  ruleField(state, line, number);
}

export function parseRules(text: string): Rule[] {
  const state: ParseState = {
    rules: [],
    ids: new Set(),
    inRules: false,
    sawSection: false,
    seen: new Set(),
  };
  for (const [index, line] of text.split(/\r?\n/).entries())
    parseLine(state, line, index + 1);
  finishRule(state);
  if (!state.sawSection)
    throw new Unreadable("the rules catalog has no `pattern_rules` list");
  if (!state.rules.length)
    throw new Unreadable("the rules catalog has no rules in `pattern_rules`");
  return state.rules;
}

function readCatalog(catalog: string): Rule[] {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(catalog);
  } catch (error) {
    throw new Unreadable(
      `cannot read rules file ${catalog}: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (!stats.isFile())
    throw new Unreadable(`the rules path is not a file: ${catalog}`);
  let text: string;
  try {
    text = readFileSync(catalog, "utf8");
  } catch (error) {
    throw new Unreadable(
      `cannot read rules file ${catalog}: ${error instanceof Error ? error.message : error}`,
    );
  }
  return parseRules(text);
}

/** Whether git shows the path deleted in the current change (staged or unstaged). */
function deletedInChange(file: string): boolean {
  try {
    const result = Bun.spawnSync(
      [
        "git",
        "diff",
        "HEAD",
        "--name-only",
        "--diff-filter=D",
        "--no-renames",
        "-z",
        "--",
        `:(literal)${file}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) return false;
    const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (top.exitCode !== 0) return false;
    const root = top.stdout.toString().replace(/\n$/, "");
    const target = resolve(file);
    return result.stdout
      .toString()
      .split("\0")
      .filter(Boolean)
      .some((path) => resolve(root, path) === target);
  } catch (error) {
    throw new Unreadable(
      `named file does not exist (${file}), and git could not be run: ${error instanceof Error ? error.message : error}`,
    );
  }
}

// JavaScript accepts the common ERE constructs used by this catalog; translate
// POSIX character classes explicitly rather than silently changing their meaning.
export function ere(pattern: string): RegExp {
  const classes: Record<string, string> = {
    space: "\\s",
    blank: " \\t",
    digit: "0-9",
    alpha: "A-Za-z",
    alnum: "A-Za-z0-9",
    lower: "a-z",
    upper: "A-Z",
    xdigit: "A-Fa-f0-9",
    cntrl: "\\x00-\\x1f\\x7f",
    print: "\\x20-\\x7e",
    graph: "\\x21-\\x7e",
    punct: "!-/:-@\\[-`{-~",
  };
  return new RegExp(
    pattern.replace(/\[:([a-z]+):\]/g, (_match, name: string) => {
      const value = classes[name];
      if (value === undefined)
        throw new Unreadable(`unsupported POSIX character class: ${name}`);
      return value;
    }),
  );
}
export function globMatches(
  path: string,
  glob: string,
  platform = process.platform,
): boolean {
  // Catalog globs use / on every OS; preserve literal backslashes on POSIX.
  const candidate = platform === "win32" ? path.replaceAll("\\", "/") : path;
  return ere(
    `^${glob.replace(/\./g, "\\.").replace(/\*\*/g, "\x01").replace(/\*/g, "[^/]*").split("\x01").join(".*")}$`,
  ).test(candidate);
}
interface Compiled {
  rule: Rule;
  pattern: RegExp;
  follow?: RegExp | undefined;
  globs: string[];
}
/** Compile every rule's pattern, companion and exclusions up front, so an
 * invalid one is refused even when no file reaches it. */
function compileRules(rules: Rule[]): Compiled[] {
  return rules.map((rule) => {
    const globs = rule.exclude.split(",").filter(Boolean);
    for (const glob of globs) globMatches("", glob);
    return {
      rule,
      pattern: ere(rule.pattern),
      follow: rule.follow_check ? ere(rule.follow_check) : undefined,
      globs,
    };
  });
}
/** The checked files among the named ones; a path the change deletes is
 * skipped and any other missing or non-file path is refused. */
function statIfPresent(file: string): ReturnType<typeof statSync> | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch (error) {
    throw new Unreadable(
      `cannot inspect named file ${file}: ${error instanceof Error ? error.message : error}`,
    );
  }
}
function assertReadableFile(
  file: string,
  stats: NonNullable<ReturnType<typeof statSync>>,
): void {
  if (!stats.isFile())
    throw new Unreadable(`named path is not a file: ${file}`);
  try {
    accessSync(file, constants.R_OK);
  } catch (error) {
    throw new Unreadable(
      `cannot read named file ${file}: ${error instanceof Error ? error.message : error}`,
    );
  }
}
function namedFiles(args: string[]): string[] {
  const files: string[] = [];
  for (const file of args) {
    const stats = statIfPresent(file);
    if (stats) {
      assertReadableFile(file, stats);
      files.push(file);
    } else if (!deletedInChange(file))
      throw new Unreadable(`named file does not exist: ${file}`);
  }
  return files;
}
/** The violating lines of one file for one rule. */
function hitsIn(text: string, { pattern, follow }: Compiled, window: number) {
  const lines = text.replace(/\n$/, "").split("\n");
  const hits: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (!pattern.test(line)) continue;
    if (
      follow &&
      window >= 0 &&
      lines.slice(index, index + window + 1).some((line) => follow.test(line))
    )
      continue;
    hits.push(`${index + 1}:${follow ? " " : ""}${line}`);
  }
  return hits;
}
export function checkAdrRules(
  args = process.argv.slice(2),
  env = process.env,
): number {
  const catalog = env.RULES || ".adr-rules.yaml";
  const rules = readCatalog(catalog);
  const compiled = compileRules(rules);
  const window = Number(env.WINDOW || "2");
  if (!Number.isSafeInteger(window))
    throw new Unreadable("WINDOW must be a safe integer");
  const files = namedFiles(args);
  let critical = 0;
  let warnings = 0;
  const texts = new Map<string, string>();
  const readFiles = new Set<string>();
  for (const entry of compiled) {
    const { rule, follow, globs } = entry;
    for (const file of files) {
      if (globs.some((glob) => globMatches(file, glob))) continue;
      let text = texts.get(file);
      if (text === undefined) {
        try {
          text = readFileSync(file, "utf8");
        } catch (error) {
          throw new Unreadable(
            `cannot read named file ${file}: ${error instanceof Error ? error.message : error}`,
          );
        }
        texts.set(file, text);
      }
      readFiles.add(file);
      if (text.includes("\0") && !follow) continue;
      const hits = hitsIn(text, entry, window);
      if (!hits.length) continue;
      const severity = rule.severity || "warning";
      console.log(
        `[${severity}] ${file} — ${rule.message} [${rule.id}]\n${hits.map((hit) => `    ${hit}`).join("\n")}`,
      );
      if (severity === "critical" || env.STRICT === "1") critical++;
      else warnings++;
    }
  }
  console.log("");
  if (critical) {
    console.log(
      `${critical} blocking ADR-rule violation(s)${warnings ? `, ${warnings} warning(s)` : ""}.`,
    );
    return 1;
  }
  if (warnings)
    console.log(
      `${warnings} ADR-rule warning(s) (non-blocking; STRICT=1 to fail).`,
    );
  console.log(
    `OK — checked ${rules.length} rule${rules.length === 1 ? "" : "s"} against ${readFiles.size} file${readFiles.size === 1 ? "" : "s"}; no blocking ADR-rule violations`,
  );
  return 0;
}
if (import.meta.main) {
  try {
    process.exitCode = checkAdrRules();
  } catch (error) {
    process.exitCode = couldNotCheck(
      "adr-rules-check",
      error instanceof Error ? error.message : String(error),
    );
  }
}
