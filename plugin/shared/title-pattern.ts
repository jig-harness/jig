/**
 * The pull-request title pattern (`pull_requests.title_pattern`): a title
 * template with the issue key and the summary as placeholders, for
 * repositories whose protected branches require the tracker key in every
 * commit. With squash merges the title is that commit's subject.
 *
 * Pure functions, read by the pull-request policy (validation), `pr-plan.ts`
 * (rendering) and the audit (matching the pattern against recent trunk
 * subjects).
 */

import { JigError } from "./errors.ts";
import { isRecord } from "./guards.ts";

/** The placeholders a title pattern uses; each appears exactly once. */
const TITLE_PLACEHOLDERS = ["key", "summary"] as const;

/** Share of recent trunk subjects that must match the pattern for it to fit. */
export const TITLE_SHARE = 0.8;

/** Fewest subjects the history needs to judge a pattern from. */
const TITLE_MIN_SUBJECTS = 5;

/**
 * How a tracker writes an issue key in a title: `prefixed` (`ENG-123`, Linear
 * and Jira) or `hash` (`#123`, GitHub Issues).
 */
export type KeyForm = "prefixed" | "hash";

const KEY_SHAPES: Record<KeyForm, string> = {
  prefixed: String.raw`[A-Za-z][A-Za-z0-9]*-\d+`,
  hash: String.raw`#[1-9]\d*`,
};

/** The suffix a squash merge appends to a subject: ` (#123)`. */
const SQUASH_SUFFIX = String.raw`(?: \(#\d+\))?`;

const PLACEHOLDER = /\{([^{}]*)\}/g;

/** Throws unless `pattern` is a usable title pattern. */
export function validateTitlePattern(pattern: string): void {
  const names = [...pattern.matchAll(PLACEHOLDER)].map((m) => m[1] ?? "");
  for (const name of names)
    if (!(TITLE_PLACEHOLDERS as readonly string[]).includes(name))
      throw new JigError(
        "pr-policy-invalid",
        `pull_requests.title_pattern uses an unknown placeholder {${name}}; the placeholders are ${TITLE_PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}`,
      );
  if (/[\r\n]/.test(pattern))
    throw new JigError(
      "pr-policy-invalid",
      `pull_requests.title_pattern must be a single line (got ${JSON.stringify(pattern)})`,
    );
  for (const placeholder of TITLE_PLACEHOLDERS)
    if (names.filter((n) => n === placeholder).length !== 1)
      throw new JigError(
        "pr-policy-invalid",
        `pull_requests.title_pattern must contain {${placeholder}} exactly once (got ${JSON.stringify(pattern)})`,
      );
  if (/[{}]/.test(pattern.replace(PLACEHOLDER, "")))
    throw new JigError(
      "pr-policy-invalid",
      `pull_requests.title_pattern has an unbalanced brace: ${JSON.stringify(pattern)}`,
    );
}

/**
 * `pull_requests.title_pattern` from the `pull_requests` section: `null`
 * unless `format` is `pattern`, which requires it. Throws on a pattern that
 * is not a nonempty string, is not usable, or is set under another format.
 */
export function parseTitlePattern(
  section: Record<string, unknown>,
  format: string | null,
): string | null {
  const value = section.title_pattern;
  const declared = value !== undefined && value !== null;
  if (format !== "pattern") {
    if (declared)
      throw new JigError(
        "pr-policy-invalid",
        "pull_requests.title_pattern needs pull_requests.title_format set to pattern",
      );
    return null;
  }
  if (!declared)
    throw new JigError(
      "pr-policy-invalid",
      "pull_requests.title_format pattern needs pull_requests.title_pattern, such as {key}: {summary}",
    );
  if (typeof value !== "string" || value.trim() === "")
    throw new JigError(
      "pr-policy-invalid",
      "pull_requests.title_pattern must be a nonempty string",
    );
  validateTitlePattern(value);
  return value;
}

/** The title for `key` and `summary` under `pattern`. */
export function renderTitle(
  pattern: string,
  key: string,
  summary: string,
): string {
  return pattern.replace(PLACEHOLDER, (_, name: string) =>
    name === "key" ? key : summary,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * Whether the pattern ends in a `hash` key in parentheses that follows a space
 * or the summary directly, which cannot be told from a squash merge's ` (#n)`
 * suffix (the summary absorbs the space), so the pattern cannot be judged from
 * subjects. Other literal text before the parenthesis, such as `-` or `[`, is
 * something the suffix cannot supply.
 */
export function keyIsAmbiguous(pattern: string, form: KeyForm): boolean {
  return form === "hash" && /(?: |\{summary\})\(\{key\}\)$/.test(pattern);
}

/** Whether `subject` is a title `pattern` renders, ignoring a squash merge's ` (#n)` suffix. */
export function matchesTitlePattern(
  pattern: string,
  subject: string,
  form: KeyForm,
): boolean {
  let source = "";
  let last = 0;
  for (const m of pattern.matchAll(PLACEHOLDER)) {
    source += escapeRegExp(pattern.slice(last, m.index));
    source += m[1] === "key" ? KEY_SHAPES[form] : String.raw`\S.*`;
    last = m.index + m[0].length;
  }
  source += escapeRegExp(pattern.slice(last));
  return new RegExp(`^${source}${SQUASH_SUFFIX}$`).test(subject);
}

/** Semantic Versioning 2.0.0 expression (matches changelog/lint-structure.ts). */
const SEMVER_SOURCE = String.raw`(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?`;

const RELEASE_SUBJECT = new RegExp(
  String.raw`^chore\(release\): v?${SEMVER_SOURCE}(?:\s+\[skip ci\])?${SQUASH_SUFFIX}$`,
);

const DEFAULT_CHANGELOG =
  /^(?:changelog|changes|history)(?:\.(?:md|txt|rst))?$/i;
const DEFAULT_VERSION_FILES = new Set([
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "VERSION",
  "VERSION.txt",
]);
const RELEASE_LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
]);

/** One non-merge commit read from git history, with its release-evidence signals. */
export interface HistoryCommit {
  subject: string;
  /** Tag names pointing at this commit (without `refs/tags/`). */
  tags?: readonly string[];
  /** Paths changed by this commit; `null` when a shallow boundary hides them. */
  files?: readonly string[] | null;
}

/** Repository paths and tag prefix used to verify release commits. */
export interface ReleaseEvidenceConfig {
  changelogFile?: string;
  /** Configured version files (`[]` when version lives in tags only), or undefined for standard root manifests. */
  versionFiles?: readonly string[];
  tagPrefix?: string;
  notesDir?: string;
  consumerActionsRecord?: string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Extract release-evidence settings from a parsed `.config/jig.yaml` mapping. */
export function releaseEvidenceConfig(
  config: Record<string, unknown> | null,
): ReleaseEvidenceConfig {
  const section = config?.changelog;
  if (!isRecord(section)) return {};
  const out: ReleaseEvidenceConfig = {};
  if (typeof section.file === "string" && section.file.trim() !== "")
    out.changelogFile = normalizePath(section.file.trim());
  if (typeof section.tag_prefix === "string")
    out.tagPrefix = section.tag_prefix;
  if (typeof section.notes_dir === "string" && section.notes_dir.trim() !== "")
    out.notesDir = normalizePath(section.notes_dir.trim());
  if (
    typeof section.consumer_actions_record === "string" &&
    section.consumer_actions_record.trim() !== ""
  )
    out.consumerActionsRecord = normalizePath(
      section.consumer_actions_record.trim(),
    );
  if (isRecord(section.version)) {
    if (section.version.tags === true) out.versionFiles = [];
    else if (Array.isArray(section.version.files))
      out.versionFiles = section.version.files.flatMap((entry) =>
        isRecord(entry) &&
        typeof entry.path === "string" &&
        entry.path.trim() !== ""
          ? [normalizePath(entry.path.trim())]
          : [],
      );
  }
  return out;
}

/** Git arguments that read recent non-merge commits with tags and changed paths. */
export function historyLogArgs(ref: string, limit: number): string[] {
  return [
    "-c",
    "core.quotepath=false",
    "log",
    "--no-merges",
    "--decorate=full",
    "--name-only",
    "--no-renames",
    "-n",
    String(limit),
    "--format=%x1e%H%x1f%D%x1f%s",
    ref,
    "--",
  ];
}

/** Parse a `.git/shallow` file into its boundary commit hashes. */
export function parseShallowBoundary(text: string): ReadonlySet<string> {
  return new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

/** Parse `historyLogArgs` stdout into commits; commits at `shallowBoundary` get `files: null`. */
export function parseHistoryLog(
  stdout: string,
  shallowBoundary?: ReadonlySet<string> | "all",
): HistoryCommit[] {
  const commits: HistoryCommit[] = [];
  for (const chunk of stdout.split("\x1e")) {
    if (chunk === "") continue;
    const [header = "", ...rest] = chunk.split(/\r?\n/);
    const [sha = "", refs = "", ...subjectParts] = header.split("\x1f");
    const tags = refs
      .split(", ")
      .filter((r) => r.startsWith("tag: refs/tags/"))
      .map((r) => r.slice("tag: refs/tags/".length));
    const cut = shallowBoundary === "all" || shallowBoundary?.has(sha) === true;
    commits.push({
      subject: subjectParts.join("\x1f"),
      tags,
      files: cut ? null : rest.filter((line) => line !== ""),
    });
  }
  return commits;
}

function isReleaseTag(tag: string, tagPrefix?: string): boolean {
  const prefix = tagPrefix !== undefined ? escapeRegExp(tagPrefix) : "v?";
  return new RegExp(`^${prefix}${SEMVER_SOURCE}$`).test(tag);
}

function hasReleaseFiles(
  files: readonly string[],
  evidence?: ReleaseEvidenceConfig,
): boolean {
  if (files.length === 0) return false;
  const versionSet =
    evidence?.versionFiles !== undefined
      ? new Set(evidence.versionFiles)
      : DEFAULT_VERSION_FILES;
  const notesPrefix = `${evidence?.notesDir ?? "changes"}/`;
  let sawChangelog = false;
  let sawVersion = false;
  for (const raw of files) {
    const p = normalizePath(raw);
    if (
      evidence?.changelogFile !== undefined
        ? p === evidence.changelogFile
        : DEFAULT_CHANGELOG.test(p)
    )
      sawChangelog = true;
    else if (versionSet.has(p)) sawVersion = true;
    else if (
      !p.startsWith(notesPrefix) &&
      p !== evidence?.consumerActionsRecord &&
      !RELEASE_LOCKFILES.has(p)
    )
      return false;
  }
  return sawChangelog && sawVersion;
}

/**
 * Whether `commit` is an evidenced release commit, an ordinary commit, or
 * unreadable because a shallow boundary hides its changed files.
 */
function classifyReleaseCommit(
  commit: HistoryCommit,
  evidence?: ReleaseEvidenceConfig,
): "release" | "ordinary" | "unreadable" {
  if (!RELEASE_SUBJECT.test(commit.subject)) return "ordinary";
  if ((commit.tags ?? []).some((t) => isReleaseTag(t, evidence?.tagPrefix)))
    return "release";
  if (commit.files === null) return "unreadable";
  if (commit.files && hasReleaseFiles(commit.files, evidence)) return "release";
  return "ordinary";
}

/**
 * Exclude evidenced release commits from `commits`; commits without release
 * evidence, or whose file evidence is hidden by a shallow boundary, stay in
 * the sample as ordinary commits.
 */
export function filterReleaseCommits(
  commits: readonly HistoryCommit[],
  evidence?: ReleaseEvidenceConfig,
  opts?: { limit?: number; keep?: (subject: string) => boolean },
): { subjects: string[]; unreadable: boolean } {
  const subjects: string[] = [];
  let unreadable = false;
  for (const commit of commits) {
    if (commit.subject.trim() === "") continue;
    if (!opts?.keep?.(commit.subject)) {
      const kind = classifyReleaseCommit(commit, evidence);
      if (kind === "release") continue;
      if (kind === "unreadable") unreadable = true;
    }
    subjects.push(commit.subject);
    if (opts?.limit !== undefined && subjects.length >= opts.limit) break;
  }
  return { subjects, unreadable };
}

/**
 * How many of `subjects` follow `pattern`; callers pass eligible non-merge
 * subjects. When `limit` is given, at most that many subjects are judged.
 * `null` when fewer than `TITLE_MIN_SUBJECTS` remain.
 */
export function titlePatternShare(
  pattern: string,
  subjects: readonly string[],
  form: KeyForm,
  limit?: number,
): { matching: number; total: number } | null {
  const eligible = subjects.filter((s) => s.trim() !== "");
  const own = limit === undefined ? eligible : eligible.slice(0, limit);
  if (own.length < TITLE_MIN_SUBJECTS) return null;
  return {
    matching: own.filter((s) => matchesTitlePattern(pattern, s, form)).length,
    total: own.length,
  };
}
