/**
 * The size of a change as the pull-request budget counts it
 * (`pull_requests.size_budget`): the authored changed lines of `git diff
 * --numstat`, leaving out the files the budget does not count. A pure rename
 * or move counts only its changed lines (git's rename detection reports none).
 */
import { posix } from "node:path";
import { matchesGlob } from "../glob.ts";

/**
 * Files whose changed lines the size budget does not count, and why: the
 * audit record (`/jig:audit`) is rewritten whole by every audit, so counting
 * it would put any pull request that commits it over a budget its own change
 * fits.
 */
export const AUDIT_RECORD: UncountedRule = {
  pattern: ".config/jig-audit.yaml",
  kind: "literal",
  why: "the audit record, rewritten by every audit",
};

/** One path rule: a literal path, a glob, a file basename (a lockfile), or a `vendor/` path segment. */
export interface UncountedRule {
  pattern: string;
  kind: "literal" | "glob" | "basename" | "vendor";
  why: string;
}

/** The rules a caller that did not read the repository applies: the audit record alone. */
function builtInUncounted(): UncountedRule[] {
  return [AUDIT_RECORD];
}

/** A file left out of the size, with its changed lines and why. */
export interface Uncounted {
  path: string;
  lines: number;
  why: string;
}

function isVendorPath(path: string, segment: string): boolean {
  return path.startsWith(`${segment}/`) || path.includes(`/${segment}/`);
}

function ruleMatches(rule: UncountedRule, path: string): boolean {
  switch (rule.kind) {
    case "literal":
      return path === rule.pattern;
    case "glob":
      return matchesGlob(path, rule.pattern);
    case "basename":
      return posix.basename(path) === rule.pattern;
    case "vendor":
      return isVendorPath(path, rule.pattern);
  }
}

function ruleFor(
  path: string,
  rules: readonly UncountedRule[],
): string | undefined {
  return rules.find((rule) => ruleMatches(rule, path))?.why;
}

/** A numstat column as a line count; a binary file's `-` counts none. */
function count(column: string): number {
  return /^\d+$/.test(column) ? Number(column) : 0;
}

/** The paths a numstat path names: a rename as both its old and its new path. */
function pathsOf(path: string): string[] {
  const arrow = path.indexOf(" => ");
  if (arrow < 0) return [path];
  if (path.startsWith("{")) {
    const close = path.indexOf("}");
    if (close > 0) {
      const before = path.slice(0, path.indexOf("{"));
      const after = path.slice(close + 1);
      const inside = path.slice(path.indexOf("{") + 1, close);
      const [oldPart = "", newPart = ""] = inside.split(" => ");
      return [`${before}${oldPart}${after}`, `${before}${newPart}${after}`];
    }
  }
  const oldPath = path.slice(0, arrow);
  const newPath = path.slice(arrow + 4);
  return [oldPath, newPath];
}

function recordFile(
  path: string,
  added: string,
  deleted: string,
  from: string,
  to: string,
  rules: readonly UncountedRule[],
): { kept: number; uncounted?: Uncounted } {
  const lines = count(added) + count(deleted);
  const fromWhy = ruleFor(from, rules);
  const toWhy = ruleFor(to, rules);
  // A move between a counted and an uncounted path counts the side that is
  // authored: its additions land at `to`, its deletions leave `from`.
  const kept =
    (toWhy === undefined ? count(added) : 0) +
    (fromWhy === undefined ? count(deleted) : 0);
  const why = toWhy ?? fromWhy;
  return why === undefined
    ? { kept }
    : { kept, uncounted: { path, lines: lines - kept, why } };
}

/** One file of a change: its counted lines, and what the rules leave out of it. */
export interface MeasuredFile {
  /** The path the counted lines are at: the new one, unless only the old one is authored. */
  path: string;
  kept: number;
  uncounted?: Uncounted;
}

/** `git diff` arguments whose output `measureFilesZ` reads, renames detected whatever the user's git configuration. */
export function numstatZArgs(range: string): string[] {
  return ["diff", "--numstat", "-z", "--find-renames", range];
}

interface NumstatRecord {
  added: string;
  deleted: string;
  from: string;
  to: string;
}

/**
 * The records of `git diff --numstat -z`. NUL separation handles renames
 * (including brace notation and arrow text in ordinary filenames) and special
 * characters without quoting ambiguity:
 *   - normal record: `<added>\t<deleted>\t<path>\0`
 *   - rename record: `<added>\t<deleted>\t\0<old-path>\0<new-path>\0`
 */
function* numstatRecords(numstatZ: string): Generator<NumstatRecord> {
  const parts = numstatZ.split("\0").values();
  for (const entry of parts) {
    const match = /^([^\t]*)\t([^\t]*)\t(.*)$/s.exec(entry);
    if (match === null) continue;
    const [, added = "", deleted = "", path = ""] = match;
    const from = path === "" ? (parts.next().value ?? "") : path;
    const to = path === "" ? (parts.next().value ?? "") : path;
    yield { added, deleted, from, to };
  }
}

/**
 * Every file of `git diff --numstat -z` with its changed lines (added plus
 * deleted, binary files ignored) as the rules count them.
 */
export function measureFilesZ(
  numstatZ: string,
  rules: readonly UncountedRule[] = builtInUncounted(),
): MeasuredFile[] {
  return [...numstatRecords(numstatZ)].map(({ added, deleted, from, to }) => ({
    path: ruleFor(to, rules) === undefined ? to : from,
    ...recordFile(
      from === to ? to : `${from} => ${to}`,
      added,
      deleted,
      from,
      to,
      rules,
    ),
  }));
}

/** The changed lines `measureFilesZ` counts, and every file the rules leave out of that total. */
export function measureChangeZ(
  numstatZ: string,
  rules: readonly UncountedRule[] = builtInUncounted(),
): {
  changedLines: number;
  uncounted: Uncounted[];
} {
  const files = measureFilesZ(numstatZ, rules);
  return {
    changedLines: files.reduce((sum, file) => sum + file.kept, 0),
    uncounted: files.flatMap((file) => file.uncounted ?? []),
  };
}

/**
 * Changed lines (added plus deleted, binary files ignored) of `git diff
 * --numstat`, and every file the rules leave out of that total. `rules`
 * defaults to the audit record alone, so a caller that did not read the
 * repository still leaves it out and names it.
 */
export function measureChange(
  numstat: string,
  rules: readonly UncountedRule[] = builtInUncounted(),
): {
  changedLines: number;
  uncounted: Uncounted[];
} {
  let changedLines = 0;
  const uncounted: Uncounted[] = [];
  for (const line of numstat.split("\n")) {
    const [added, deleted, path] = line.split("\t");
    if (added === undefined || deleted === undefined) continue;
    if (path === undefined) {
      changedLines += count(added) + count(deleted);
      continue;
    }
    const [from = path, to = from] = pathsOf(path);
    const r = recordFile(path, added, deleted, from, to, rules);
    changedLines += r.kept;
    if (r.uncounted !== undefined) uncounted.push(r.uncounted);
  }
  return { changedLines, uncounted };
}

/** Changed lines between `baseRef` and HEAD, as `measureChange` counts them. */
export function countChangedLines(
  numstat: string,
  rules?: readonly UncountedRule[],
): number {
  return measureChange(numstat, rules).changedLines;
}

/** What the size leaves out, as a clause after it: `, not counting <path> (<n> lines, <why>)`. */
export function uncountedNote(uncounted: readonly Uncounted[]): string {
  if (uncounted.length === 0) return "";
  return `, not counting ${uncounted.map((u) => `${u.path} (${u.lines} lines, ${u.why})`).join(", ")}`;
}
