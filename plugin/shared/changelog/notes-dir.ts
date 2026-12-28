// The repository side of change notes: where they are, in which order they
// merged, and git's view of a branch. Shared by release.ts and check.ts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { LEAKY_GIT_ENV, spawnSync } from "../guarded-git-spawn.ts";
import { type ChangeNote, parseNote } from "./change-notes.ts";
import { ChangelogError } from "./errors.ts";
import type { Format } from "./formats.ts";
import {
  currentVersion,
  type FileReader,
  type VersionSource,
} from "./versions.ts";

/** Where a repository keeps its notes, its changelog and its version, and the format they follow. */
export interface NotesConfig {
  root: string;
  /** The notes directory, relative to the root. */
  notes: string;
  /** The changelog, relative to the root. */
  changelog: string;
  format: Format;
  /** Where the released version lives. */
  version: VersionSource;
  /** What a version's tag puts before it. */
  tagPrefix: string;
}

/**
 * Whether a repository-relative path is a note: a Markdown file directly in
 * the notes directory, other than its README. The release step reads exactly
 * these, so the branch check counts exactly these.
 */
export function isNoteFile(notes: string, path: string): boolean {
  const name = posix.basename(path);
  return (
    posix.dirname(path) === posix.normalize(notes).replace(/\/+$/, "") &&
    name.endsWith(".md") &&
    name.toLowerCase() !== "readme.md"
  );
}

/**
 * The file name, within the notes folder, of the note a branch carries: the
 * branch's name with every character but a letter, a digit, `.`, `_` or `-`
 * replaced by `-` and cut to its first 64 characters, so a long name stays
 * within what a file system allows, then the first eight hexadecimal digits
 * of the SHA-256 of the full name, which keep `feat/x` and `feat-x` (and two
 * names alike in their first 64 characters) apart.
 */
export function noteName(branch: string): string {
  const digest = new Bun.CryptoHasher("sha256")
    .update(branch)
    .digest("hex")
    .slice(0, 8);
  return `${branch.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64)}-${digest}.md`;
}

/** The note files, by name. */
function noteFiles(config: NotesConfig): string[] {
  const dir = join(config.root, config.notes);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => isNoteFile(config.notes, posix.join(config.notes, f)))
    .sort();
}

/**
 * Every note, read and checked, in the order the merges adding them landed on
 * the current branch (a note not committed yet sorts last). Notes from one
 * merge keep file-name order.
 */
export function readNotes(config: NotesConfig): {
  notes: ChangeNote[];
  errors: string[];
  landedIn: Map<string, string | null>;
} {
  const notes: ChangeNote[] = [];
  const errors: string[] = [];
  for (const file of noteFiles(config)) {
    // Forward slashes on every platform: a note's name is a repository path.
    const path = posix.join(config.notes, file);
    const parsed = parseNote(
      path,
      readFileSync(join(config.root, path), "utf8"),
      config.format,
    );
    errors.push(...parsed.errors);
    if (parsed.note) notes.push(parsed.note);
  }
  const landedIn = landings(
    config.root,
    notes.map((n) => n.file),
  );
  const order = mergeOrder(config.root);
  const position = (file: string) =>
    order.get(landedIn.get(file) ?? "") ?? Number.POSITIVE_INFINITY;
  notes.sort(
    (a, b) =>
      position(a.file) - position(b.file) || a.file.localeCompare(b.file),
  );
  return { notes, errors, landedIn };
}

const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;

const isPlain = (path: string) =>
  PLAIN_PATH.test(path) &&
  posix.normalize(path) === path &&
  !path.startsWith("/") &&
  !path.startsWith("../") &&
  !path.endsWith("/") &&
  path !== "." &&
  path !== "..";

/**
 * The commit on the first-parent line of `revision` (the merge, or the squashed
 * commit) that last added each path; null when none has. The last addition
 * is the note as it is now, so a file name reused after a release counts
 * from its new merge. First-parent history is the order merges landed in,
 * which commit timestamps are not: two merges can share a second, and a
 * commit's date can be anything its author set.
 *
 * One git process answers for every plain path (`A-Z a-z 0-9 . _ - /`) it
 * finds, since a repository can hold hundreds of notes. Every other path, and
 * any plain path missing from that output or left unanswered when it fails,
 * asks git alone so encoding, quoting, globbing, former folders and output
 * limits stay exact.
 */
export function landings(
  root: string,
  paths: string[],
  revision = "HEAD",
): Map<string, string | null> {
  const landingOf = (path: string) =>
    tryGit(root, [
      "log",
      "--first-parent",
      "--diff-filter=A",
      "-1",
      "--format=%H",
      revision,
      "--",
      path,
    ])?.trim() || null;
  const landed = new Map<string, string | null>(paths.map((p) => [p, null]));
  const wanted = new Set<string>();
  for (const path of landed.keys()) {
    if (isPlain(path)) wanted.add(path);
    else landed.set(path, landingOf(path));
  }
  if (wanted.size <= 1) {
    for (const only of wanted) landed.set(only, landingOf(only));
    return landed;
  }
  const folders = [...new Set([...wanted].map((path) => posix.dirname(path)))];
  const out = tryGit(root, [
    "log",
    "--first-parent",
    "--diff-filter=A",
    "--no-renames",
    "--name-only",
    "--relative",
    "-z",
    // NUL-frame commits so a historical odd path cannot disturb later plain names.
    "--format=%x00%H",
    revision,
    "--",
    ...folders,
  ]);
  if (out) recordLandings(out, wanted, landed);
  for (const missing of wanted) landed.set(missing, landingOf(missing));
  return landed;
}

function recordLandings(
  out: string,
  wanted: Set<string>,
  landed: Map<string, string | null>,
): void {
  for (const record of out.replace(/^\0|\0$/g, "").split("\0\0")) {
    const [commit, first, ...rest] = record.split("\0");
    if (!commit || first === undefined) continue;
    for (const entry of [first.replace(/^\n/, ""), ...rest]) {
      if (!PLAIN_PATH.test(entry) || !wanted.has(entry)) continue;
      landed.set(entry, commit);
      wanted.delete(entry);
    }
    if (wanted.size === 0) break;
  }
}

/** Each commit on the branch's first-parent line, by its position from the root. */
function mergeOrder(root: string): Map<string, number> {
  const commits = (
    tryGit(root, ["rev-list", "--first-parent", "--reverse", "HEAD"]) ?? ""
  )
    .split("\n")
    .filter(Boolean);
  return new Map(commits.map((commit, i) => [commit, i]));
}

/** The files of the working tree, by path relative to the root. */
export function workingTree(root: string): FileReader {
  return (path) => {
    const full = join(root, path);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  };
}

/** Every tag of the repository; none when git cannot list them. */
export function tagsOf(root: string): string[] {
  return (tryGit(root, ["tag", "--list"]) ?? "").split("\n").filter(Boolean);
}

/** The version released now, from the working tree. */
export function currentVersionOf(config: NotesConfig): string {
  const read = workingTree(config.root);
  return currentVersion(config.version, {
    read,
    format: config.format,
    tagPrefix: config.tagPrefix,
    changelog: read(config.changelog) ?? "",
    tags: () => tagsOf(config.root),
  });
}

/**
 * Git settings that change how every pathspec it is given is read: this
 * skill's pathspecs carry their meaning in their own magic (`fileAt` writes
 * `:(literal)`), which `GIT_LITERAL_PATHSPECS` would make part of the file
 * name, so a lookup for the committed `.config/jig.yaml` finds no entry and
 * the check reads a configured base as not configured.
 */
const PATHSPEC_GIT_ENV = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const;

/**
 * The environment a child process gets: this one's, without what a git hook
 * exports and without the settings that reinterpret a pathspec.
 */
export function gitEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(
        ([key]) =>
          !(LEAKY_GIT_ENV as readonly string[]).includes(key.toUpperCase()) &&
          !(PATHSPEC_GIT_ENV as readonly string[]).includes(key.toUpperCase()),
      ),
    ),
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * Bound Git listings and other output. The strict reader allows whole blobs
 * to grow independently of this limit.
 */
export const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

function gitResult(
  root: string,
  args: string[],
  timeout?: number,
  maxBuffer = MAX_GIT_OUTPUT_BYTES,
) {
  return spawnSync("git", ["-C", root, ...args], {
    env: gitEnv(),
    maxBuffer,
    timeout,
  });
}

/**
 * git's output, or null when git fails (no repository, an unknown revision)
 * or its output could not be read whole.
 */
export function tryGit(root: string, args: string[]): string | null {
  const result = gitResult(root, args);
  return !result.error && result.status === 0 ? result.stdout : null;
}

export class GitReadError extends ChangelogError {}

/** git's output, or a failure naming the command and its diagnostic. */
export function readGit(
  root: string,
  args: string[],
  timeout = 30_000,
): string {
  // Read whole revision files, including changelogs that grow every release.
  const result = gitResult(
    root,
    args,
    timeout,
    args[0] === "show" ? Infinity : MAX_GIT_OUTPUT_BYTES,
  );
  if (result.error || result.status !== 0) {
    const detail = [result.error?.message, result.stderr?.trim()].filter(
      Boolean,
    );
    throw new GitReadError(
      `git ${args.join(" ")} failed: ${detail.join("; ") || result.signal || `exit ${result.status}`}`,
    );
  }
  return result.stdout;
}

/** A file at a revision; null only when the revision's tree has no such path. */
export function fileAt(root: string, rev: string, path: string): string | null {
  const paths = readGit(root, [
    "ls-tree",
    "--name-only",
    "-z",
    rev,
    "--",
    `:(literal)${path}`,
  ]);
  return paths ? readGit(root, ["show", `${rev}:${path}`]) : null;
}
