/**
 * The pull-request title pattern (`pull_requests.title_pattern`): a title
 * template with the issue key and the summary as placeholders, for
 * repositories whose protected branches require the tracker key in every
 * commit. With squash merges the title is that commit's subject.
 *
 * Pure pattern functions are read by the pull-request policy (validation),
 * `pr-plan.ts` (rendering) and the audit (matching the pattern against recent
 * trunk subjects). `readRecentSubjects` is the shared history reader used by
 * both `/jig:audit` (`titlePatternShare`) and `detectTitleFormat`
 * (`inferTitleFormat`).
 */

import { readFileSync } from "node:fs";
import { nextVersion } from "./changelog/change-notes.ts";
import {
  type ChangelogConfig,
  parseChangelogSection,
  type Resolved,
  resolve as resolveChangelog,
} from "./changelog/config.ts";
import { releasedVersions } from "./changelog/formats.ts";
import { fileAt, isNoteFile, tryGit } from "./changelog/notes-dir.ts";
import { readVersion, withVersion } from "./changelog/versions.ts";
import { layeredConfig } from "./consumer.ts";
import { JigError, swallow } from "./errors.ts";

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

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const UNRELEASED_RE =
  /^docs\(changelog\): write ([1-9]\d*) change note\(s\) under Unreleased$/;
const DIFF_FLAGS = "diff-tree --no-commit-id -r --name-status --no-renames -z";
const LOG_FLAGS = "log --no-merges -n 120 -z --format=%H%x00%P%x00%s";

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

type Match = { version: string } | { notes: number };
type Entry = [string, string];
type Scan = {
  root: string;
  cfg: ChangelogConfig;
  cut: ReadonlySet<string> | "all" | null;
};
type Ctx = {
  before: (p: string) => string | null;
  after: (p: string) => string | null;
  res: Resolved;
  entries: Entry[];
  prevV: string[];
  nextV: string[];
};

const isOneStep = (prev: string, ver: string) =>
  SEMVER_RE.test(prev) &&
  (["patch", "minor", "major"] as const).some(
    (b) => nextVersion(prev, [b]) === ver,
  );

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const isShared = (res: Resolved, [s, p]: Entry) =>
  (p === res.changelog && s === "M") ||
  (s === "D" && isNoteFile(res.notes, p)) ||
  (p === res.config.consumerActionsRecord && (s === "A" || s === "M"));

function matchSubject(s: string, cfg: ChangelogConfig): Match | null {
  const pr = cfg.release.push === "pull-request";
  if (s.startsWith("chore(release): ")) {
    const ver = pr ? s.slice(16).replace(/ \(#[1-9]\d*\)$/, "") : s.slice(16);
    if (SEMVER_RE.test(ver)) return { version: ver };
  }
  const un =
    !pr && cfg.unreleased !== "wait" ? UNRELEASED_RE.exec(s)?.[1] : undefined;
  return un !== undefined ? { notes: Number(un) } : null;
}

function verifyVersions(ctx: Ctx, ver: string) {
  if (ctx.res.version.kind !== "files") return false;
  const texts = new Map<string, string>();
  let prev: string | null = null;
  for (const vf of ctx.res.version.files) {
    const raw = ctx.before(vf.path);
    const held = raw === null ? null : readVersion(vf, raw);
    if (raw === null || held === null || (prev !== null && held !== prev))
      return false;
    prev = held;
    texts.set(vf.path, withVersion(vf, texts.get(vf.path) ?? raw, held, ver));
  }
  return (
    prev !== null &&
    isOneStep(prev, ver) &&
    [...texts].every(([p, t]) => t === ctx.after(p))
  );
}

function verifyStamp(ctx: Ctx, path: string, ver: string) {
  const [a, b] = [ctx.before(path), ctx.after(path)];
  if (a === null || b === null) return false;
  let out = a;
  for (const { files, from, to } of ctx.res.config.placeholders)
    if (files.some((g) => new Bun.Glob(g).match(path)))
      out = out.replaceAll(from, to.replaceAll("{version}", ver));
  return out !== a && out === b;
}

function verifyReleaseBody(ctx: Ctx, ver: string) {
  const vfs = ctx.res.version.kind === "files" ? ctx.res.version.files : [];
  const vp = new Set(vfs.map((f) => f.path));
  const mod = new Set(ctx.entries.filter(([s]) => s === "M").map(([, p]) => p));
  const ok =
    mod.has(ctx.res.changelog) &&
    [...vp].every((p) => mod.has(p)) &&
    ctx.nextV[0] === ver &&
    sameList(ctx.prevV, ctx.nextV.slice(1)) &&
    ctx.entries.every(
      (e) =>
        isShared(ctx.res, e) ||
        (e[0] === "M" && (vp.has(e[1]) || verifyStamp(ctx, e[1], ver))),
    );
  if (!ok) return false;
  return ctx.res.version.kind === "files"
    ? verifyVersions(ctx, ver)
    : isOneStep(ctx.prevV[0] ?? "0.0.0", ver);
}

function verifyRelease(scan: Scan, sha: string, parent: string, match: Match) {
  try {
    const raw = tryGit(scan.root, [...DIFF_FLAGS.split(" "), parent, sha]);
    const parts = raw ? raw.replace(/\0$/, "").split("\0") : [];
    if (!parts.length || parts.length % 2) return false;
    const entries: Entry[] = [];
    for (let i = 0; i < parts.length; i += 2)
      entries.push([parts[i] ?? "", parts[i + 1] ?? ""]);
    const before = (p: string) => fileAt(scan.root, parent, p);
    const after = (p: string) => fileAt(scan.root, sha, p);
    const res = resolveChangelog(scan.root, scan.cfg, before);
    const [bLog, aLog] = [before(res.changelog), after(res.changelog)];
    if (bLog === null || aLog === null) return false;
    const prevV = releasedVersions(bLog, res.format);
    const nextV = releasedVersions(aLog, res.format);
    const ctx: Ctx = { before, after, res, entries, prevV, nextV };
    if ("version" in match) return verifyReleaseBody(ctx, match.version);
    const notes = entries.filter(
      ([s, p]) => s === "D" && isNoteFile(res.notes, p),
    ).length;
    return (
      res.unreleased === "write" &&
      sameList(prevV, nextV) &&
      notes === match.notes &&
      entries.some(([s, p]) => s === "M" && p === res.changelog) &&
      entries.every((e) => isShared(res, e))
    );
  } catch (e) {
    swallow(e, "commit could not be verified as a release commit");
    return false;
  }
}

const SHALLOW_PATH = "rev-parse --path-format=absolute --git-path shallow";

function shallowCut(root: string): Scan["cut"] {
  if (tryGit(root, ["rev-parse", "--is-shallow-repository"])?.trim() !== "true")
    return null;
  const p = tryGit(root, SHALLOW_PATH.split(" "))?.trim();
  if (!p) return "all";
  try {
    return new Set(
      readFileSync(p, "utf8").trim().split(/\r?\n/).filter(Boolean),
    );
  } catch (e) {
    swallow(e, "shallow boundary file could not be read");
    return "all";
  }
}

function classify(scan: Scan | null, c: string[]) {
  const [sha = "", parent = "", subject = ""] = c;
  const match = scan ? matchSubject(subject, scan.cfg) : null;
  if (!match || !scan) return "keep";
  if (scan.cut === "all" || scan.cut?.has(sha) === true) return "unreadable";
  return parent && verifyRelease(scan, sha, parent, match) ? "exclude" : "keep";
}

function readScan(root: string, cfgIn?: Record<string, unknown> | null) {
  try {
    const raw =
      cfgIn !== undefined
        ? cfgIn?.changelog
        : layeredConfig(root).values.changelog;
    const cfg = parseChangelogSection(raw);
    return cfg ? { root, cfg, cut: shallowCut(root) } : null;
  } catch (e) {
    swallow(e, "changelog configuration could not be read for title history");
    return null;
  }
}

/**
 * Recent eligible non-merge subjects on `ref`, excluding only commits verified
 * against the configured changelog release step; `null` if history is unread.
 */

export function readRecentSubjects(
  root: string,
  ref: string,
  opts?: { config?: Record<string, unknown> | null; limit?: number },
): { subjects: string[]; unreadable: boolean } | null {
  const limit = opts?.limit ?? 30;
  const out = tryGit(root, [...LOG_FLAGS.split(" "), ref, "--"]);
  if (!out) return out === "" ? { subjects: [], unreadable: false } : null;
  const scan = readScan(root, opts?.config);
  const fields = out.split("\0");
  const subjects: string[] = [];
  let unreadable = false;
  for (let i = 0; i + 2 < fields.length && subjects.length < limit; i += 3) {
    const commit = fields.slice(i, i + 3);
    if ((commit[2] ?? "").trim() === "") continue;
    const verdict = classify(scan, commit);
    if (verdict === "exclude") continue;
    if (verdict === "unreadable") unreadable = true;
    subjects.push(commit[2] ?? "");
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
