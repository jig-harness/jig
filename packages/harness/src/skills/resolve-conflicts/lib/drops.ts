/**
 * The dropped-change check: which lines that a side added relative to the
 * base are missing from the resolved file.
 *
 * It compares whole files, not only the conflict regions. Resolving a file by
 * taking one side wholesale (`git checkout --ours`) also throws away the
 * other side's edits that git had already merged cleanly elsewhere in the
 * file; only a whole-file comparison sees those.
 *
 * The restored-deletion check compares the other way: lines one side
 * removed in a deletion hunk that the other side left unchanged must not
 * reappear in the resolved file.
 *
 * Lines are compared trimmed and exactly. Blank lines and lines with no
 * letter or digit (braces, punctuation) are ignored: they recur everywhere
 * and say nothing about whether a change survived.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { git, indexBlob, readBlob } from "../../../shared/conflicts/git.ts";
import type { SideName } from "../../../shared/conflicts/operation.ts";

interface AddedLine {
  /** 1-based line number in the side's version of the file. */
  line: number;
  text: string;
}

export interface Dropped {
  side: SideName;
  line: number;
  text: string;
}

export interface Restored {
  /** The side that deleted the line since the merge base. */
  side: SideName;
  /** The side that left it unchanged. */
  other: SideName;
  /** 1-based line number in the other side's version of the file. */
  line: number;
  text: string;
}

/** A line worth checking: it carries at least one letter or digit. */
export function significant(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function lines(text: string): string[] {
  const all = text.split("\n").map((line) => line.replace(/\r$/, ""));
  if (all.at(-1) === "") all.pop();
  return all;
}

/**
 * The significant lines `sideBlob` adds relative to `baseBlob`. Without a
 * base (both sides added the file) every line counts as added; without a
 * side blob (the side deleted the file) it added nothing.
 */
function addedLines(
  root: string,
  baseBlob: string | null,
  sideBlob: string | null,
): AddedLine[] {
  if (sideBlob === null) return [];
  if (baseBlob === null)
    return lines(readBlob(root, sideBlob))
      .map((text, i) => ({ line: i + 1, text: text.trim() }))
      .filter((added) => significant(added.text));
  const diff = git(root, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--text",
    "--unified=0",
    baseBlob,
    sideBlob,
  ]);
  const added: AddedLine[] = [];
  let inHunks = false;
  let next = 0;
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      inHunks = true;
      next = Number(header[1]);
      continue;
    }
    if (!inHunks) continue;
    if (line.startsWith("+")) {
      const text = line.slice(1).trim();
      if (significant(text)) added.push({ line: next, text });
      next++;
    }
  }
  return added;
}

/**
 * The significant lines `sideBlob` deletes relative to `baseBlob`, with
 * their line numbers in the base. A hunk that also adds lines replaces
 * them rather than deleting them, so its lines are not deletions.
 * Without a base (both sides added the file) it deleted nothing; without
 * a side blob (the side deleted the file) every base line is deleted.
 */
function deletedLines(
  root: string,
  baseBlob: string | null,
  sideBlob: string | null,
): AddedLine[] {
  if (baseBlob === null) return [];
  if (sideBlob === null)
    return lines(readBlob(root, baseBlob))
      .map((text, i) => ({ line: i + 1, text: text.trim() }))
      .filter((deleted) => significant(deleted.text));
  const diff = git(root, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--text",
    "--unified=0",
    baseBlob,
    sideBlob,
  ]);
  const deleted: AddedLine[] = [];
  let inHunks = false;
  let next = 0;
  let removed: AddedLine[] = [];
  let added = false;
  const flush = () => {
    if (inHunks && !added) deleted.push(...removed);
    removed = [];
    added = false;
  };
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const header = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
    if (header) {
      flush();
      inHunks = true;
      next = Number(header[1]);
      continue;
    }
    if (!inHunks) continue;
    if (line.startsWith("-")) {
      const text = line.slice(1).trim();
      if (significant(text)) removed.push({ line: next, text });
      next++;
    } else if (line.startsWith("+")) added = true;
    else if (line.startsWith(" ")) next++;
  }
  flush();
  return deleted;
}

/**
 * The significant lines absent from `resolved` that one side deleted
 * relative to the base while the other side left them unchanged. Their line
 * numbers are in the other side's version of the file.
 */
export function restoredLines(
  root: string,
  stages: {
    base: string | null;
    ours: string | null;
    theirs: string | null;
  },
  resolved: string,
): Restored[] {
  const present = new Set(lines(resolved).map((line) => line.trim()));
  const restored: Restored[] = [];
  for (const side of ["ours", "theirs"] as const) {
    const other: SideName = side === "ours" ? "theirs" : "ours";
    const otherBlob = stages[other];
    if (otherBlob === null) continue;
    const kept = new Map<string, number>();
    lines(readBlob(root, otherBlob)).forEach((line, i) => {
      const text = line.trim();
      if (significant(text) && !kept.has(text)) kept.set(text, i + 1);
    });
    for (const deleted of deletedLines(root, stages.base, stages[side])) {
      const line = kept.get(deleted.text);
      if (line === undefined || !present.has(deleted.text)) continue;
      restored.push({ side, other, line, text: deleted.text });
    }
  }
  return restored;
}

/** The added lines of each side that are absent from `resolved`. */
export function droppedLines(
  root: string,
  stages: {
    base: string | null;
    ours: string | null;
    theirs: string | null;
  },
  resolved: string,
): Dropped[] {
  const present = new Set(lines(resolved).map((line) => line.trim()));
  const dropped: Dropped[] = [];
  for (const side of ["ours", "theirs"] as const)
    for (const added of addedLines(root, stages.base, stages[side]))
      if (!present.has(added.text)) dropped.push({ side, ...added });
  return dropped;
}

/**
 * The resolved text of `path`: what is staged for it, or, before it is
 * staged, the working-tree file. Null when it exists in neither.
 */
export function resolvedText(root: string, path: string): string | null {
  const blob = indexBlob(root, path);
  if (blob !== null) return readBlob(root, blob);
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return null;
  }
}
