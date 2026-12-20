/**
 * The effective file list and diff of a review: what the change touches,
 * read with every git setting that could change what the diff shows fixed on
 * the command line, so neither the caller's git configuration nor the
 * change's own attributes file can hide an edit.
 *
 * Lockfiles and generated/vendored artifacts can be excluded from the raw
 * patch body, and a deterministic byte cap prevents oversized diffs from
 * blowing up lens review briefs; omitted files are recorded in a `# ` stat
 * summary footer that `diffLines()` skips safely. The exclusions and the cap
 * narrow only that payload: the complete diff written beside it holds every
 * touched path's patch, so a consumer that needs line evidence for an
 * omitted path still has it.
 */
import {
  appendFileSync,
  lstatSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { unquote } from "../../../../../plugin/shared/review-lenses/diff-lines.ts";

/** One git call's outcome. */
export interface GitResult {
  code: number;
  stdout: string;
}

/**
 * Runs git in the reviewed tree. It rejects unless the exit status is one of
 * `accept`, so a failed call never passes as an empty answer.
 */
export type Git = (
  args: string[],
  accept: readonly number[],
) => Promise<GitResult>;

export class EffectiveDiffError extends Error {
  override name = "EffectiveDiffError";
}

/** Default maximum bytes of raw patch text included in an effective diff. */
export const DEFAULT_MAX_DIFF_BYTES = 200_000;

/**
 * Lockfiles and generated/minified/vendored bundles excluded from lens diff
 * bodies by default. Each excluded file still stays in the effective file list
 * and is listed with line stats in the diff's summary footer.
 */
export const DEFAULT_EXCLUDED_DIFF_PATTERNS: readonly string[] = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "Podfile.lock",
  "flake.lock",
  "packages.lock.json",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.min.mjs",
  "**/vendor/**/*.mjs",
];

/** The most footer lines one effective diff carries, however many files it omits. */
const MAX_FOOTER_LINES = 40;
/** The most bytes one effective diff's footer takes. */
const MAX_FOOTER_BYTES = 8_000;

export interface EffectiveDiffOptions {
  /** Glob or filename patterns excluded from raw patch text. Defaults to `DEFAULT_EXCLUDED_DIFF_PATTERNS`. */
  exclude?: readonly string[];
  /** Repository-relative paths the base catalog declares generated, excluded by exact identity. */
  generated?: readonly string[];
  /** Deterministic byte cap on raw patch text (`Infinity` disables). Defaults to `DEFAULT_MAX_DIFF_BYTES`. */
  maxBytes?: number;
  /** Where the complete, uncapped diff is streamed for lens selection. */
  fullDiffPath?: string;
  /** Where the complete list of omitted files is written. */
  omittedListPath?: string;
}

/** What is wrong with the git `git --version` printed, or null when it is new enough. */
export function gitVersionProblem(output: string): string | null {
  const match = /git version (\d+)\.(\d+)/.exec(output);
  if (!match)
    return `review needs git 2.41 or later (for --attr-source), and cannot read the version from: ${output.trim()}`;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 41)
    ? null
    : `review needs git 2.41 or later (for --attr-source); this git is ${major}.${minor}`;
}

/**
 * Options every patch takes: no colour, no external diff or textconv, every
 * file as text, and the default algorithm and indent heuristic, so
 * `diff.algorithm` and `diff.indentHeuristic` cannot change the hunks.
 */
const PATCH = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--text",
  "--diff-algorithm=myers",
  "--indent-heuristic",
];
/** Paths from the tree's root, with the standard prefixes, and no context lines. */
const LAYOUT = [
  "--no-relative",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-U0",
  "--inter-hunk-context=0",
];
/** How many paths one tracked diff names, as `xargs` would split them. */
const PATHS_PER_CALL = 200;

function trackedListArgs(base: string): string[] {
  return [
    "--literal-pathspecs",
    `--attr-source=${base}`,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    "--ignore-submodules=none",
    "--name-only",
    "-z",
    base,
  ];
}

function trackedDiffArgs(base: string, paths: readonly string[]): string[] {
  return [
    "--literal-pathspecs",
    `--attr-source=${base}`,
    "-c",
    "core.quotePath=false",
    "diff",
    ...PATCH,
    "--no-renames",
    "--ignore-submodules=none",
    "--submodule=short",
    ...LAYOUT,
    base,
    "--",
    ...paths,
  ];
}

function trackedNumstatArgs(base: string, paths: readonly string[]): string[] {
  return [
    "--literal-pathspecs",
    `--attr-source=${base}`,
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    "--ignore-submodules=none",
    "--numstat",
    "-z",
    base,
    "--",
    ...paths,
  ];
}

/**
 * The comparison of one file with nothing. Attributes come from the base
 * here too: without `--attr-source`, a clean filter the change assigns to
 * its own new file would apply.
 */
function addedFileArgs(base: string, path: string): string[] {
  return [
    `--attr-source=${base}`,
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-index",
    ...PATCH,
    ...LAYOUT,
    "--",
    "/dev/null",
    path,
  ];
}

function addedNumstatArgs(base: string, path: string): string[] {
  return [
    `--attr-source=${base}`,
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-index",
    "--no-ext-diff",
    "--no-textconv",
    "--numstat",
    "-z",
    "--",
    "/dev/null",
    path,
  ];
}

export function nulSeparated(text: string): string[] {
  if (text && !text.endsWith("\0"))
    throw new EffectiveDiffError("git's path list is not NUL terminated");
  return text.split("\0").filter(Boolean);
}

/** The changed paths git tracks, and the untracked ones, since `base`. */
export async function changedPaths(
  git: Git,
  base: string,
): Promise<{ tracked: string[]; untracked: string[] }> {
  const tracked = nulSeparated((await git(trackedListArgs(base), [0])).stdout);
  const untracked = nulSeparated(
    (await git(["ls-files", "--others", "--exclude-standard", "-z"], [0]))
      .stdout,
  );
  return { tracked, untracked };
}

/**
 * Refuse a named path the reviewed tree does not hold, or one whose folder
 * leads outside it through a link: a comparison with nothing reads such a
 * file's contents into the diff. A link as the last component is compared as
 * a link, never followed.
 */
export function requireExisting(root: string, paths: readonly string[]): void {
  const realRoot = realpathSync(root);
  for (const path of paths) {
    const full = join(root, path);
    if (lstatSync(full, { throwIfNoEntry: false }) === undefined)
      throw new EffectiveDiffError(
        `--files names a path that does not exist in the reviewed tree: ${path}`,
      );
    const part = relative(realRoot, realpathSync(dirname(full)));
    if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
      throw new EffectiveDiffError(
        `--files names a path that leaves the reviewed tree through a link: ${path}`,
      );
  }
}

/** Whether `path` matches any exclusion pattern (basename or repo-relative glob). */
export function isExcludedDiffPath(
  path: string,
  patterns: readonly string[],
): boolean {
  const normalized = path.replaceAll("\\", "/");
  const base = basename(normalized);
  for (const raw of patterns) {
    const pattern = raw.replaceAll("\\", "/");
    if (!pattern) continue;
    if (!pattern.includes("/") && !pattern.includes("*")) {
      if (base === pattern || normalized === pattern) return true;
      continue;
    }
    if (normalized === pattern) return true;
    const glob = new Bun.Glob(pattern);
    if (glob.match(normalized)) return true;
  }
  return false;
}

/**
 * Whether `path` is one the base catalog declares generated. Catalog outputs
 * are literal repository-relative paths, so they are compared exactly and a
 * backslash in a Git path is a character of that path, not a separator.
 */
export function isGeneratedDiffPath(
  path: string,
  generated: readonly string[],
): boolean {
  for (const output of generated) if (output === path) return true;
  return false;
}

interface OmittedStat {
  path: string;
  reason: "excluded" | "size-cap";
  added: number | null;
  removed: number | null;
  bytes?: number;
}

function parseNumstatCount(raw: string | undefined): number | null {
  if (raw === undefined || raw === "-") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseNumstatZ(
  stdout: string,
): Map<string, { added: number | null; removed: number | null }> {
  const stats = new Map<
    string,
    { added: number | null; removed: number | null }
  >();
  for (const entry of stdout.split("\0")) {
    const parts = entry.split("\t");
    if (parts.length < 3) continue;
    stats.set(parts.slice(2).join("\t"), {
      added: parseNumstatCount(parts[0]),
      removed: parseNumstatCount(parts[1]),
    });
  }
  return stats;
}

async function excludedStats(
  git: Git,
  base: string,
  excludedTracked: readonly string[],
  excludedAdded: readonly string[],
): Promise<OmittedStat[]> {
  const trackedStats = new Map<
    string,
    { added: number | null; removed: number | null }
  >();
  for (let i = 0; i < excludedTracked.length; i += PATHS_PER_CALL) {
    const out = (
      await git(
        trackedNumstatArgs(base, excludedTracked.slice(i, i + PATHS_PER_CALL)),
        [0],
      )
    ).stdout;
    for (const [k, v] of parseNumstatZ(out)) trackedStats.set(k, v);
  }
  const results: OmittedStat[] = excludedTracked.map((path) => {
    const st = trackedStats.get(path);
    return {
      path,
      reason: "excluded",
      added: st?.added ?? null,
      removed: st?.removed ?? null,
    };
  });
  for (const path of excludedAdded) {
    const res = await git(addedNumstatArgs(base, path), [0, 1]);
    const parsed = parseNumstatZ(res.stdout);
    const first = [...parsed.values()][0];
    results.push({
      path,
      reason: "excluded",
      added: first?.added ?? null,
      removed: first?.removed ?? null,
    });
  }
  return results;
}

/** The path one `---`/`+++` line names, unquoted, without its `a/` or `b/` prefix. */
function sectionLinePath(line: string, prefix: string): string | null {
  const name = line.replace(/\t$/, "");
  if (name === "/dev/null") return null;
  try {
    const path = name.startsWith('"') ? unquote(name) : name;
    return path.startsWith(prefix) ? path.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

/** The index of the quote that closes an opening one, escapes honoured. */
function closingQuote(text: string, start: number): number {
  for (let at = start + 1; at < text.length; at++) {
    if (text[at] === "\\") {
      at++;
      continue;
    }
    if (text[at] === '"') return at;
  }
  return text.length - 1;
}

/** The first two paths a `diff --git` header holds, quoted or not. */
function headerTokens(rest: string): string[] {
  const paths: string[] = [];
  let at = 0;
  while (at < rest.length && paths.length < 2) {
    if (rest[at] === '"') {
      const end = closingQuote(rest, at);
      paths.push(rest.slice(at, end + 1));
      at = end + 1;
    } else {
      const end = rest.indexOf(" ", at);
      const stop = end < 0 ? rest.length : end;
      paths.push(rest.slice(at, stop));
      at = stop;
    }
    while (rest[at] === " ") at++;
  }
  return paths;
}

/** The new path a `diff --git` header names, whether either side is quoted. */
function headerPath(line: string): string | null {
  const second = headerTokens(line.slice("diff --git ".length))[1];
  return second === undefined ? null : sectionLinePath(second, "b/");
}

/** Split a unified diff into whole per-file sections starting with `diff --git `. */
export function splitDiffSections(
  diff: string,
): Array<{ path: string; text: string }> {
  if (!diff) return [];
  const parts = diff.split(/(?=^diff --git )/m).filter(Boolean);
  return parts.map((text) => {
    const plusLine = /^\+\+\+ (.*)$/m.exec(text)?.[1];
    const minusLine = /^--- (.*)$/m.exec(text)?.[1];
    const plus =
      plusLine === undefined ? null : sectionLinePath(plusLine, "b/");
    const minus =
      minusLine === undefined ? null : sectionLinePath(minusLine, "a/");
    const headerLine = /^diff --git (.*)$/m.exec(text)?.[1];
    const header =
      headerLine === undefined ? null : headerPath(`diff --git ${headerLine}`);
    return { path: plus ?? minus ?? header ?? "(unknown)", text };
  });
}

function sectionLineCounts(text: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/** A path as one physical line: anything but printable ASCII becomes a JSON literal. */
function statPath(path: string): string {
  return /^[\x20-\x7e]+$/.test(path) ? path : JSON.stringify(path);
}

function formatStat(stat: OmittedStat, maxBytes: number): string {
  const counts =
    stat.added === null && stat.removed === null
      ? "binary/stat unavailable"
      : `+${stat.added ?? 0}/-${stat.removed ?? 0}`;
  if (stat.reason === "excluded") {
    return `# - ${statPath(stat.path)} (excluded: lockfile/generated, ${counts})`;
  }
  const size = stat.bytes === undefined ? "" : `, ${stat.bytes} bytes`;
  return `# - ${statPath(stat.path)} (omitted: exceeds ${maxBytes}-byte diff cap, ${counts}${size})`;
}

/**
 * The bounded construction of one effective diff: sections are added as they
 * arrive, each file boundary is measured against the cap, and the footer is
 * bounded too. The complete omitted list goes to a separate file, so a change
 * with thousands of omitted paths cannot grow the payload without bound.
 */
class BoundedDiff {
  private readonly kept: string[] = [];
  private readonly capped: OmittedStat[] = [];
  private keptBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  add(sections: readonly { path: string; text: string }[]): void {
    for (const section of sections) {
      const bytes = Buffer.byteLength(section.text, "utf8");
      if (
        Number.isFinite(this.maxBytes) &&
        this.keptBytes + bytes > this.maxBytes
      ) {
        const counts = sectionLineCounts(section.text);
        this.capped.push({
          path: section.path,
          reason: "size-cap",
          added: counts.added,
          removed: counts.removed,
          bytes,
        });
        continue;
      }
      this.kept.push(section.text);
      this.keptBytes += bytes;
    }
  }

  finish(excluded: readonly OmittedStat[], omittedListPath?: string): string {
    const allOmitted = [...excluded, ...this.capped].sort(
      (a, b) => Number(a.path > b.path) - Number(a.path < b.path),
    );
    const body = this.kept.join("");
    if (omittedListPath !== undefined)
      writeFileSync(
        omittedListPath,
        allOmitted.length === 0
          ? ""
          : `${allOmitted.map((s) => statPath(s.path)).join("\n")}\n`,
      );
    if (allOmitted.length === 0) return body;

    const header = `# Effective diff summary: omitted ${allOmitted.length} file(s) (${excluded.length} excluded, ${this.capped.length} size-capped)`;
    const lines = [header];
    let footerBytes = Buffer.byteLength(`${header}\n`, "utf8");
    let included = 0;
    for (const stat of allOmitted) {
      const line = formatStat(stat, this.maxBytes);
      const bytes = Buffer.byteLength(`${line}\n`, "utf8");
      if (
        included >= MAX_FOOTER_LINES ||
        footerBytes + bytes > MAX_FOOTER_BYTES
      )
        break;
      lines.push(line);
      footerBytes += bytes;
      included++;
    }
    const remaining = allOmitted.length - included;
    if (remaining > 0) {
      const pointer =
        omittedListPath === undefined ? "" : ` (full list: ${omittedListPath})`;
      lines.push(`# ... ${remaining} more omitted file(s)${pointer}`);
    }
    const prefix = body && !body.endsWith("\n") ? "\n" : "";
    return `${body}${prefix}${lines.join("\n")}\n`;
  }
}

/**
 * Apply the deterministic byte cap at file boundaries and append a bounded
 * `# ` stat summary for any excluded or capped files. Every emitted patch
 * stays a valid unified diff for `diffLines()`.
 */
export function boundEffectiveDiff(
  rawDiff: string,
  excluded: readonly OmittedStat[],
  maxBytes: number,
  omittedListPath?: string,
): string {
  const bounded = new BoundedDiff(maxBytes);
  bounded.add(splitDiffSections(rawDiff));
  return bounded.finish(excluded, omittedListPath);
}

/**
 * The effective diff: the tracked paths against `base`, then each of
 * `added` against nothing. Each call runs alone and its status is checked:
 * the tracked diff must exit 0, a comparison with nothing 0, or 1 with a
 * patch. Any other outcome throws, so a partial diff is never returned.
 *
 * Files matching `options.exclude` (lockfiles and generated artifacts by
 * default) are omitted from the raw patch and reported with line stats in the
 * footer; patches exceeding `options.maxBytes` are capped deterministically at
 * file boundaries with a stat summary.
 */
function partitionExcluded(
  paths: readonly string[],
  patterns: readonly string[],
  generated: readonly string[],
): { kept: string[]; excluded: string[] } {
  const kept: string[] = [];
  const excluded: string[] = [];
  for (const path of paths) {
    if (isGeneratedDiffPath(path, generated)) excluded.push(path);
    else if (isExcludedDiffPath(path, patterns)) excluded.push(path);
    else kept.push(path);
  }
  return { kept, excluded };
}

/** The tracked paths' patches, one git call per `PATHS_PER_CALL` paths. */
async function trackedPatches(
  git: Git,
  base: string,
  paths: readonly string[],
): Promise<string[]> {
  const chunks: string[] = [];
  for (let i = 0; i < paths.length; i += PATHS_PER_CALL)
    chunks.push(
      (
        await git(
          trackedDiffArgs(base, paths.slice(i, i + PATHS_PER_CALL)),
          [0],
        )
      ).stdout,
    );
  return chunks;
}

/** One added file's patch against nothing. */
async function addedPatch(
  git: Git,
  base: string,
  path: string,
): Promise<string> {
  const result = await git(addedFileArgs(base, path), [0, 1]);
  if (result.code === 1 && !result.stdout.startsWith("diff --git "))
    throw new EffectiveDiffError(`git could not compare ${path} with nothing`);
  return result.stdout;
}

/**
 * Append the excluded paths' patches to the complete diff. The bounded diff
 * leaves them out, but the lens selector derives its line evidence from the
 * complete one, and an excluded path is still in the effective file list: a
 * lens triggered by changed lines in a lockfile or a generated output must
 * see those lines, so the complete diff cannot be the bounded one.
 */
async function appendExcluded(
  git: Git,
  base: string,
  fullDiffPath: string,
  tracked: readonly string[],
  added: readonly string[],
): Promise<void> {
  for (const chunk of await trackedPatches(git, base, tracked))
    appendFileSync(fullDiffPath, chunk);
  for (const path of added)
    appendFileSync(fullDiffPath, await addedPatch(git, base, path));
}

export async function effectiveDiff(
  git: Git,
  base: string,
  tracked: readonly string[],
  added: readonly string[],
  options: EffectiveDiffOptions = {},
): Promise<string> {
  const patterns = options.exclude ?? DEFAULT_EXCLUDED_DIFF_PATTERNS;
  const generated = options.generated ?? [];
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const tPart = partitionExcluded(tracked, patterns, generated);
  const aPart = partitionExcluded(added, patterns, generated);
  const full = options.fullDiffPath;
  if (full !== undefined) writeFileSync(full, "");

  const bounded = new BoundedDiff(maxBytes);
  for (const chunk of await trackedPatches(git, base, tPart.kept)) {
    if (full !== undefined) appendFileSync(full, chunk);
    bounded.add(splitDiffSections(chunk));
  }
  for (const path of aPart.kept) {
    const patch = await addedPatch(git, base, path);
    if (full !== undefined) appendFileSync(full, patch);
    bounded.add(splitDiffSections(patch));
  }
  if (full !== undefined)
    await appendExcluded(git, base, full, tPart.excluded, aPart.excluded);

  const excluded =
    tPart.excluded.length > 0 || aPart.excluded.length > 0
      ? await excludedStats(git, base, tPart.excluded, aPart.excluded)
      : [];
  return bounded.finish(excluded, options.omittedListPath);
}
