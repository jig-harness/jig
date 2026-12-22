/**
 * The parts of a unified diff this study reads: each changed file, its hunks
 * and its size in added and removed lines. It reads git's unified format as
 * `review`'s effective diff writes it (`--no-renames`, `--src-prefix=a/`,
 * `--dst-prefix=b/`), unquotes paths git wrote quoted, and throws on a
 * malformed hunk so a partial diff never stands for the change.
 */
import { swallow } from "../../plugin/shared/errors.ts";
import {
  DiffError,
  unquote,
} from "../../packages/harness/src/shared/review-lenses/diff-lines.ts";

export { DiffError, unquote };

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  added: number;
  removed: number;
}

export interface ChangedFile {
  /** The path at the reviewed head; for a deleted file, the path it had. */
  path: string;
  deleted: boolean;
  hunks: Hunk[];
  added: number;
  removed: number;
  /** Change size in lines: added plus removed. */
  size: number;
}

/** A path name git wrote after a prefix, without quotes or a trailing tab. */
function nameWith(raw: string, prefix: "a/" | "b/"): string | null {
  const name =
    raw.startsWith('"') && raw.endsWith('"')
      ? unquote(raw)
      : raw.replace(/\t$/, "");
  if (name === "/dev/null") return null;
  if (!name.startsWith(prefix)) {
    throw new DiffError(`a diff path lacks its ${prefix} prefix: ${raw}`);
  }
  return name.slice(prefix.length);
}

interface PathPair {
  oldPath: string | null;
  newPath: string | null;
}

function pathPairAt(rest: string, at: number): PathPair | null {
  const oldRaw = rest.slice(0, at);
  if (!oldRaw.startsWith("a/")) return null;
  try {
    return {
      oldPath: nameWith(oldRaw, "a/"),
      newPath: nameWith(rest.slice(at + 1), "b/"),
    };
  } catch (error) {
    swallow(error, "this split is not a path pair; try the next one");
    return null;
  }
}

function headerPairs(rest: string): PathPair[] {
  const pairs: PathPair[] = [];
  for (
    let at = rest.indexOf(" b/");
    at !== -1;
    at = rest.indexOf(" b/", at + 1)
  ) {
    const pair = pathPairAt(rest, at);
    if (pair !== null) pairs.push(pair);
  }
  return pairs;
}

/** The two paths `diff --git` names, for a binary file with no `+++` line. */
function headerPaths(rest: string): PathPair {
  const tokens = rest.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? [];
  if (tokens.length === 2) {
    return {
      oldPath: nameWith(tokens[0] ?? "", "a/"),
      newPath: nameWith(tokens[1] ?? "", "b/"),
    };
  }
  if (tokens.length <= 2) return { oldPath: null, newPath: null };
  const pairs = headerPairs(rest);
  const same = pairs.find(
    (pair) => pair.oldPath !== null && pair.oldPath === pair.newPath,
  );
  return same ?? pairs[0] ?? { oldPath: null, newPath: null };
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface Cursor {
  lines: string[];
  at: number;
}

interface Counts {
  oldLeft: number;
  newLeft: number;
}

function hunkHeader(header: string): Hunk {
  const match = HUNK.exec(header);
  if (!match) throw new DiffError(`malformed hunk header: ${header}`);
  return {
    oldStart: Number(match[1]),
    oldLines: Number(match[2] ?? 1),
    newStart: Number(match[3]),
    newLines: Number(match[4] ?? 1),
    added: 0,
    removed: 0,
  };
}

function applyHunkLine(
  line: string,
  hunk: Hunk,
  file: ChangedFile,
  counts: Counts,
): void {
  if (line.startsWith("\\")) return;
  const marker = line.charAt(0);
  if (marker === "+") {
    hunk.added += 1;
    file.added += 1;
    counts.newLeft -= 1;
    return;
  }
  if (marker === "-") {
    hunk.removed += 1;
    file.removed += 1;
    counts.oldLeft -= 1;
    return;
  }
  if (marker === " ") {
    counts.oldLeft -= 1;
    counts.newLeft -= 1;
    return;
  }
  throw new DiffError(`unexpected line in a hunk: ${line}`);
}

/** Whether a hunk line follows a hunk whose declared counts are spent. */
function surplusLine(cursor: Cursor): boolean {
  let at = cursor.at;
  while (cursor.lines[at]?.startsWith("\\")) at += 1;
  // `--- ` opens the next file's paths when a diff omits `diff --git`.
  return /^(?:[+ ]|-(?!-- ))/.test(cursor.lines[at] ?? "");
}

function readHunk(cursor: Cursor, header: string, file: ChangedFile): Hunk {
  const hunk = hunkHeader(header);
  const counts: Counts = { oldLeft: hunk.oldLines, newLeft: hunk.newLines };
  while (counts.oldLeft > 0 || counts.newLeft > 0) {
    const line = cursor.lines[cursor.at++];
    if (line === undefined) throw new DiffError("a hunk ends early");
    applyHunkLine(line, hunk, file, counts);
    if (counts.oldLeft < 0 || counts.newLeft < 0) {
      throw new DiffError(`a hunk's lines exceed its header: ${header}`);
    }
  }
  if (surplusLine(cursor)) {
    throw new DiffError(`a hunk's lines exceed its header: ${header}`);
  }
  file.size = file.added + file.removed;
  return hunk;
}

interface ParseState {
  files: ChangedFile[];
  current: ChangedFile | null;
  oldPath: string | null;
}

function emptyFile(path: string, deleted: boolean): ChangedFile {
  return { path, deleted, hunks: [], added: 0, removed: 0, size: 0 };
}

function beginFile(state: ParseState, line: string): void {
  const paths = headerPaths(line.slice("diff --git ".length));
  const path = paths.newPath ?? paths.oldPath;
  if (path === null) {
    throw new DiffError(`a diff header names no path: ${line}`);
  }
  const file = emptyFile(path, paths.newPath === null);
  state.current = file;
  state.oldPath = paths.oldPath;
  state.files.push(file);
}

function beginNewPath(state: ParseState, line: string): void {
  const newPath = nameWith(line.slice(4), "b/");
  if (state.current === null) {
    if (state.oldPath === null) {
      throw new DiffError(`a diff path comes before its file: ${line}`);
    }
    const file = emptyFile(newPath ?? state.oldPath, newPath === null);
    state.current = file;
    state.files.push(file);
    return;
  }
  state.current.deleted = newPath === null;
  state.current.path = newPath ?? state.oldPath ?? state.current.path;
}

function addHunk(state: ParseState, cursor: Cursor, line: string): void {
  if (state.current === null) {
    throw new DiffError(`a hunk comes before its file: ${line}`);
  }
  state.current.hunks.push(readHunk(cursor, line, state.current));
}

/**
 * Each changed file in `diff`, in the order the diff lists them. An empty
 * diff holds no file. A hunk with no file header, a malformed hunk header or
 * an early hunk end throws `DiffError`.
 */
export function parseDiff(diff: string): ChangedFile[] {
  const state: ParseState = { files: [], current: null, oldPath: null };
  const cursor: Cursor = { lines: diff.split("\n"), at: 0 };
  while (cursor.at < cursor.lines.length) {
    const line = cursor.lines[cursor.at++] ?? "";
    if (line.startsWith("diff --git ")) beginFile(state, line);
    else if (line.startsWith("--- ")) {
      state.oldPath = nameWith(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) beginNewPath(state, line);
    else if (line.startsWith("@@")) addHunk(state, cursor, line);
  }
  return state.files;
}

/** The added and removed lines a diff holds. */
export function diffSize(files: readonly ChangedFile[]): number {
  return files.reduce((total, file) => total + file.size, 0);
}
