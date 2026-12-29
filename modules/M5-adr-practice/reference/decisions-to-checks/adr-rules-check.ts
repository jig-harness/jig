#!/usr/bin/env bun
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { couldNotCheck } from "../../../../lib/findings.ts";
import { load } from "../../../../lib/vendor/js-yaml.mjs";
import {
  catalogField,
  patternField,
} from "../../../../plugin/shared/adr-rule-fields.ts";

class InvalidCatalog extends Error {}

function mapping(
  value: unknown,
  allowed: (key: string) => boolean,
  where: string,
) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new InvalidCatalog(`${where} must be a mapping`);
  for (const key of Object.keys(value))
    if (!allowed(key))
      throw new InvalidCatalog(`${where}: unknown field ${key}`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim())
    throw new InvalidCatalog(
      `${field} needs non-empty text. If this is a regex, put it in quotes.`,
    );
  return value;
}

function singleLine(value: unknown, field: string) {
  if (typeof value === "string" && /[\r\n\u0085\u2028\u2029]/.test(value))
    throw new InvalidCatalog(
      `${field} contains a line break. Write a single-quoted value on one line.`,
    );
  return text(value, field);
}

function parseRule(raw: unknown, index: number) {
  const rule = mapping(raw, patternField, `rule ${index + 1}`);
  const { severity = "warning", exclude = [], message = "" } = rule;
  const id = text(rule.id, "id");
  if (severity !== "critical" && severity !== "warning" && severity !== "info")
    throw new InvalidCatalog(
      `${id}: unknown severity, expected critical, warning or info`,
    );
  if (!Array.isArray(exclude))
    throw new InvalidCatalog(
      `${id}.exclude must be a list of globs. Write each as a single-quoted value on one line.`,
    );
  return {
    id,
    severity,
    message,
    pattern: ere(singleLine(rule.pattern, `${id}.pattern`)),
    follow:
      rule.follow_check === undefined
        ? undefined
        : ere(text(rule.follow_check, `${id}.follow_check`)),
    exclude: exclude.map((glob: unknown) =>
      globRegex(singleLine(glob, `${id}.exclude`)),
    ),
  };
}

export function parseRules(source: string) {
  const { pattern_rules: rules } = mapping(
    load(source),
    catalogField,
    "catalog",
  );
  if (!Array.isArray(rules) || !rules.length)
    throw new InvalidCatalog("pattern_rules must list at least one rule");
  const parsed = rules.map((raw, index) => parseRule(raw, index));
  if (new Set(parsed.map((rule) => rule.id)).size !== parsed.length)
    throw new InvalidCatalog("duplicate rule id");
  return parsed;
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
        throw new InvalidCatalog(`unsupported POSIX character class: ${name}`);
      return value;
    }),
  );
}
export function globMatches(
  path: string,
  glob: string | RegExp,
  platform = process.platform,
): boolean {
  // Catalog globs use / on every OS; preserve literal backslashes on POSIX.
  const candidate = platform === "win32" ? path.replaceAll("\\", "/") : path;
  return (typeof glob === "string" ? globRegex(glob) : glob).test(candidate);
}

function globRegex(glob: string) {
  return ere(
    `^${glob.replace(/\./g, "\\.").replace(/\*\*/g, "\x01").replace(/\*/g, "[^/]*").split("\x01").join(".*")}$`,
  );
}

function read(file: string) {
  if (!statSync(file).isFile()) throw new Error(`not a file: ${file}`);
  return readFileSync(file, "utf8");
}

// A literal pathspec can also match children of a removed directory. Require
// exactly the named deletion, even when Git normally prints relative paths.
function deleted(file: string) {
  const root = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"]);
  if (root.exitCode !== 0) return false;
  const diff = Bun.spawnSync([
    "git",
    "--literal-pathspecs",
    "diff",
    "--no-relative",
    "--no-renames",
    "--diff-filter=D",
    "--name-only",
    "-z",
    "HEAD",
    "--",
    resolve(file),
  ]);
  const [path, end] = diff.stdout.toString().split("\0");
  return (
    diff.exitCode === 0 &&
    !!path &&
    end === "" &&
    resolve(root.stdout.toString().replace(/\r?\n$/, ""), path) ===
      resolve(file)
  );
}

function namedFile(file: string) {
  try {
    return read(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && deleted(file))
      return undefined;
    throw error;
  }
}

export function checkAdrRules(
  args = process.argv.slice(2),
  env = process.env,
): number {
  const catalog = env.RULES || ".adr-rules.yaml";
  const rules = parseRules(read(catalog));
  let files = 0;
  let critical = 0;
  let warnings = 0;
  const window = Number(env.WINDOW || "2");
  if (!Number.isSafeInteger(window))
    throw new RangeError("WINDOW must be a safe integer");
  for (const file of args) {
    const text = namedFile(file);
    if (text === undefined) continue;
    files++;
    const lines = text.replace(/\n$/, "").split("\n");
    for (const rule of rules) {
      const { pattern, follow } = rule;
      if (rule.exclude.some((glob) => globMatches(file, glob))) continue;
      if (text.includes("\0") && !follow) continue;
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
      const severity = rule.severity;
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
    `OK — checked ${rules.length} rule${rules.length === 1 ? "" : "s"} against ${files} file${files === 1 ? "" : "s"}; no blocking ADR-rule violations`,
  );
  return 0;
}
if (import.meta.main) {
  try {
    process.exitCode = checkAdrRules();
  } catch (error) {
    process.exitCode = couldNotCheck(
      "adr-rules-check",
      error instanceof InvalidCatalog
        ? `${process.env.RULES || ".adr-rules.yaml"}: ${error.message}`
        : String(error),
    );
  }
}
