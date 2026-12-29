#!/usr/bin/env bun
// Interpret the small pattern_rules catalog without YAML scalar coercion.
// Fails closed on a catalog it cannot read or that has no usable rules, and on
// a named file that does not exist unless the change deletes it.
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { couldNotCheck } from "../../../../lib/findings.ts";

interface Rule {
  id: string;
  severity: string;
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
const stripQuote = (value: string) =>
  value.replace(/^[^:]*:\s*/, "").replace(/^["']|["']\s*$/g, "");

export function parseRules(text: string): Rule[] {
  const rules: Rule[] = [];
  let inRules = false;
  let sawSection = false;
  let rule: Rule | undefined;
  const finishRule = () => {
    if (!rule) return;
    const id = rule.id || "(no id)";
    if (!rule.id) throw new Unreadable("a pattern_rules entry has no id");
    if (!rule.pattern) throw new Unreadable(`rule ${id} has no \`pattern\``);
    const severity = rule.severity || "warning";
    if (!SEVERITIES.has(severity))
      throw new Unreadable(
        `rule ${id} has unknown severity \`${rule.severity}\` (want critical, warning or info)`,
      );
    rules.push(rule);
    rule = undefined;
  };
  for (const [index, line] of text.split("\n").entries()) {
    const number = index + 1;
    if (/^pattern_rules\s*:/.test(line)) {
      finishRule();
      sawSection = true;
      inRules = true;
      continue;
    }
    if (inRules && /^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(line)) {
      finishRule();
      inRules = false;
    }
    if (!inRules) continue;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\s+-\s*id\s*:/.test(line)) {
      finishRule();
      rule = {
        id: stripQuote(line),
        severity: "",
        pattern: "",
        follow_check: "",
        exclude: "",
        message: "",
      };
      if (!rule.id)
        throw new Unreadable(
          `pattern_rules entry at line ${number} has an empty id`,
        );
      continue;
    }
    if (/^\s+-\s+/.test(line))
      throw new Unreadable(
        `pattern_rules entry at line ${number} must open with \`- id:\``,
      );
    if (!rule)
      throw new Unreadable(
        `line ${number} in pattern_rules is outside a rule (a rule opens with \`- id:\`)`,
      );
    const field = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/);
    if (!field) continue;
    const key = field[1] as string;
    if (!knownField(key))
      throw new Unreadable(
        `rule ${rule.id || "(no id)"} has unknown field \`${key}\` at line ${number}`,
      );
    if (key === "id") {
      rule.id = stripQuote(line);
      continue;
    }
    if (
      !["severity", "pattern", "follow_check", "exclude", "message"].includes(
        key,
      )
    )
      continue;
    const target = key as keyof Rule;
    rule[target] =
      key === "exclude"
        ? line
            .replace(/^[^:]*:\s*\[/, "")
            .replace(/\]\s*$/, "")
            .replace(/[\s"']/g, "")
        : stripQuote(line);
  }
  finishRule();
  if (!sawSection)
    throw new Unreadable("the rules catalog has no `pattern_rules` list");
  if (!rules.length)
    throw new Unreadable("the rules catalog has no rules in `pattern_rules`");
  return rules;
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
      file,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) return false;
  const target = resolve(file);
  return result.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .some((path) => path === file || resolve(path) === target);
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
export function checkAdrRules(
  args = process.argv.slice(2),
  env = process.env,
): number {
  const catalog = env.RULES || ".adr-rules.yaml";
  const rules = readCatalog(catalog);
  const window = Number(env.WINDOW || "2");
  if (!Number.isSafeInteger(window))
    throw new Unreadable("WINDOW must be a safe integer");
  const files: string[] = [];
  for (const file of args) {
    if (existsSync(file) && statSync(file).isFile()) {
      files.push(file);
      continue;
    }
    if (deletedInChange(file)) continue;
    throw new Unreadable(
      existsSync(file)
        ? `named path is not a file: ${file}`
        : `named file does not exist: ${file}`,
    );
  }
  let critical = 0;
  let warnings = 0;
  const texts = new Map<string, string>();
  const readFiles = new Set<string>();
  for (const rule of rules) {
    const pattern = ere(rule.pattern);
    const follow = rule.follow_check ? ere(rule.follow_check) : undefined;
    for (const file of files) {
      if (
        rule.exclude
          .split(",")
          .filter(Boolean)
          .some((glob) => globMatches(file, glob))
      )
        continue;
      let text = texts.get(file);
      if (text === undefined) {
        text = readFileSync(file, "utf8");
        texts.set(file, text);
      }
      readFiles.add(file);
      if (text.includes("\0") && !follow) continue;
      const lines = text.replace(/\n$/, "").split("\n");
      const hits: string[] = [];
      for (const [index, line] of lines.entries()) {
        if (!pattern.test(line)) continue;
        if (
          follow &&
          window >= 0 &&
          lines
            .slice(index, index + window + 1)
            .some((line) => follow.test(line))
        )
          continue;
        hits.push(`${index + 1}:${follow ? " " : ""}${line}`);
      }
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
