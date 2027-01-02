// Shared branch-inspection helpers for single-product (`check.ts`) and
// multi-product (`multi-check.ts`) changelog checks.
import {
  type Format,
  unreleasedSection,
} from "../../../../../plugin/shared/changelog/formats.ts";
import {
  fenced,
  heading,
} from "../../../../../plugin/shared/changelog/markdown-blocks.ts";
import {
  fileAt,
  isNoteFile,
  tryGit,
  workingTree,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import {
  type FileReader,
  versionIn,
  type VersionSource,
} from "../../../../../plugin/shared/changelog/versions.ts";

export interface CheckResult {
  findings: string[];
  /** What the reviewer should see, though it fails nothing. */
  notices: string[];
  /** Why the branch checks did not run; null when they did. */
  skipped: string | null;
}

/** The branch as the checks read it: what it changed, and each file before and now. */
export interface Branch {
  changed: string[];
  mergeBase: string;
  atBase: FileReader;
  /** The version and the changelog the branch started from or merged last. */
  atRelease: FileReader;
  now: FileReader;
}

/** NUL-separated git output as a list; git quotes unusual names otherwise. */
export const paths = (out: string) => out.split("\0").filter(Boolean);

/**
 * The newest commit of the default branch `releases` that the branch, or the
 * merge open on it, holds and its base does not; null when it merged none.
 */
function mergedReleases(
  root: string,
  mergeBase: string,
  releases: string,
  incoming: string | undefined,
): string | null {
  const merged = tryGit(root, [
    "merge-base",
    releases,
    "HEAD",
    ...(incoming ? [incoming] : []),
  ])?.trim();
  if (!merged) return null;
  const held = tryGit(root, ["merge-base", merged, mergeBase])?.trim();
  return held === merged ? null : merged;
}

/**
 * The branch against its merge base with `base`; `skipped` on the base
 * itself, `failed` when git cannot make the comparison.
 */
export function readBranch(
  root: string,
  base: string,
  releases: string | null,
): Branch | { skipped: string } | { failed: string } {
  const head = tryGit(root, ["rev-parse", "HEAD"])?.trim();
  // An open merge's resulting commit has both parents. Compare the working
  // tree with their prospective merge base so imported releases stay base work.
  const incoming = tryGit(root, [
    "rev-parse",
    "--verify",
    "-q",
    "MERGE_HEAD^{commit}",
  ])?.trim();
  const mergeBase = tryGit(root, [
    "merge-base",
    base,
    "HEAD",
    ...(incoming ? [incoming] : []),
  ])?.trim();
  if (!head || !mergeBase)
    return {
      failed: `the branch cannot be compared with ${base} (no such revision, or no merge base): fetch it, or give a base git can find`,
    };
  const status = tryGit(root, ["status", "--porcelain", "-z"]);
  const differing = (from: string) =>
    tryGit(root, ["diff", "--name-only", "--no-renames", "-z", from]);
  const diff = differing(mergeBase);
  const merged = releases
    ? mergedReleases(root, mergeBase, releases, incoming)
    : null;
  const own = merged === null ? diff : differing(merged);
  const untracked = tryGit(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (status === null || diff === null || own === null || untracked === null)
    return {
      failed: `git could not list what the branch changes against ${base}`,
    };
  if (head === mergeBase && !paths(status).length)
    return { skipped: `HEAD is ${base}` };
  // A file as the default branch has it came with the merge.
  const written = new Set(paths(own));
  return {
    changed: [
      ...paths(diff).filter((file) => written.has(file)),
      ...paths(untracked),
    ],
    mergeBase,
    atBase: (path) => fileAt(root, mergeBase, path),
    atRelease: (path) => fileAt(root, merged ?? mergeBase, path),
    now: workingTree(root),
  };
}

/** A line's leading structure: indentation, quote markers and a list marker. */
const lead = (line: string) =>
  (/^[\s>]*(?:(?:[-*+]|\d+[.)])(?=\s|$))?/.exec(line)?.[0] ?? "").replace(
    /\d+/,
    "1",
  );

/** A non-blank line of an Unreleased section, with its place. */
type Placed = { text: string; place: string };

function places(section: string): Placed[] {
  const lines: Placed[] = [];
  let under = "";
  for (const line of fenced(section)) {
    if (line.line.trim() === "") continue;
    const text = line.line;
    const h = line.inFence ? null : heading(text);
    if (h !== null) {
      under = `${"#".repeat(h.level)} ${h.title.toLowerCase()}`;
      lines.push({ text, place: under });
    } else if (line.delimiter !== null)
      lines.push({ text, place: `fence ${line.delimiter}\n${under}` });
    else
      lines.push({
        text,
        place: `${line.inFence ? "in fence" : `lead ${lead(text)}`}\n${under}`,
      });
  }
  return lines;
}

function matchPlaces(was: Placed[], now: Placed[]): number[] | null {
  const matched: number[] = [];
  let i = 0;
  for (const line of now) {
    while (i < was.length && was[i]?.place !== line.place) i++;
    if (i === was.length) return null;
    matched.push(i++);
  }
  return matched;
}

/**
 * Whether the branch's Unreleased adds to what the base's holds, or the
 * section itself appears or goes.
 */
export function addsUnreleased(
  before: string | null,
  after: string | null,
): boolean {
  if (before === after) return false;
  if (before === null || after === null) return true;
  return matchPlaces(places(before), places(after)) === null;
}

function changedLines(
  was: Placed[],
  now: Placed[],
  matched: number[],
): { removed: string[]; added: string[] } {
  const taken = new Map(matched.map((at, n) => [at, now[n]?.text]));
  return {
    removed: was
      .filter((line, at) => taken.get(at) !== line.text)
      .map((line) => line.text),
    added: now
      .filter((line, n) => was[matched[n] ?? -1]?.text !== line.text)
      .map((line) => line.text),
  };
}

function withoutSharedTail(was: Placed[], now: Placed[]): [Placed[], Placed[]] {
  let end = 0;
  while (end < Math.min(was.length, now.length)) {
    const [a, b] = [was[was.length - 1 - end], now[now.length - 1 - end]];
    if (a?.text !== b?.text || a?.place !== b?.place) break;
    end++;
  }
  return [was.slice(0, was.length - end), now.slice(0, now.length - end)];
}

export function correctedUnreleasedFor(
  changelog: string,
  format: Format,
  branch: Branch,
): string[] {
  if (!format.hasUnreleased) return [];
  const before = branch.atRelease(changelog);
  const after = branch.now(changelog);
  if (before === null || after === null) return [];
  const was = unreleasedSection(before);
  const now = unreleasedSection(after);
  if (was === null || now === null || was === now) return [];
  const [wasLines, nowLines] = withoutSharedTail(places(was), places(now));
  const matched = matchPlaces(wasLines, nowLines);
  if (matched === null) return [];
  const { removed, added } = changedLines(wasLines, nowLines, matched);
  const listed = (title: string, lines: string[]) =>
    lines.length
      ? [`${title}\n${lines.map((line) => `  - ${line.trim()}`).join("\n")}`]
      : [];
  const lines = [
    ...listed("Lines it changes or removes:", removed),
    ...listed("Lines it adds:", added),
  ];
  return [
    `${changelog}: the branch corrects or removes entries under Unreleased; check that it changes only what was wrong. ${lines.join("\n")}`,
  ];
}

export function editedNoticesFor(notesDir: string, branch: Branch): string[] {
  return branch.changed
    .filter((f) => isNoteFile(notesDir, f) && branch.atBase(f) !== null)
    .map(
      (f) =>
        `${f} was added by an earlier branch and this one ${branch.now(f) === null ? "deletes" : "changes"} it`,
    );
}

/** Findings when a branch manually moves any version file of `version`. */
export function versionMoveFindings(
  version: VersionSource,
  branch: Branch,
  formatFinding: (path: string, before: string, after: string | null) => string,
): string[] {
  if (version.kind !== "files") return [];
  return version.files.flatMap((file) => {
    const before = versionIn(file, branch.atRelease(file.path));
    const after = versionIn(file, branch.now(file.path));
    return before !== null && before !== after
      ? [formatFinding(file.path, before, after)]
      : [];
  });
}
