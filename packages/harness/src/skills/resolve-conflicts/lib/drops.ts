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
 * reappear in the resolved file. It matches occurrences, so a line that
 * recurs in the file is restored only when the resolved file holds more
 * copies of it than the merge leaves.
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

/** One hunk of a zero-context diff, with the lines it removes and adds. */
interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Every removed line, numbered in the base. */
  removed: AddedLine[];
  /** Every added line, numbered in the side. */
  added: AddedLine[];
}

/**
 * The hunks of `sideBlob` relative to `baseBlob`, with no context lines.
 * `--inter-hunk-context=0` overrides `diff.interHunkContext`, which would
 * otherwise fuse a deletion with a nearby addition into one hunk.
 */
function hunks(root: string, baseBlob: string, sideBlob: string): Hunk[] {
  const diff = git(root, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--text",
    "--unified=0",
    "--inter-hunk-context=0",
    baseBlob,
    sideBlob,
  ]);
  const all: Hunk[] = [];
  let hunk: Hunk | undefined;
  let oldNext = 0;
  let newNext = 0;
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const header = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      hunk = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        removed: [],
        added: [],
      };
      all.push(hunk);
      oldNext = hunk.oldStart;
      newNext = hunk.newStart;
      continue;
    }
    if (hunk === undefined) continue;
    if (line.startsWith("-"))
      hunk.removed.push({ line: oldNext++, text: line.slice(1).trim() });
    else if (line.startsWith("+"))
      hunk.added.push({ line: newNext++, text: line.slice(1) });
    else if (line.startsWith(" ")) {
      oldNext++;
      newNext++;
    }
  }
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
  return hunks(root, baseBlob, sideBlob)
    .flatMap((hunk) => hunk.added)
    .map(({ line, text }) => ({ line, text: text.trim() }))
    .filter((added) => significant(added.text));
}

/**
 * The significant lines `sideBlob` deletes relative to `baseBlob`, with
 * their line numbers in the base. A hunk that also adds lines replaces
 * them rather than deleting them, so its lines are not deletions.
 * Without a side blob (the side deleted the file) every base line is deleted.
 */
function deletedLines(
  root: string,
  baseBlob: string,
  sideHunks: readonly Hunk[] | null,
): AddedLine[] {
  if (sideHunks === null)
    return lines(readBlob(root, baseBlob))
      .map((text, i) => ({ line: i + 1, text: text.trim() }))
      .filter((deleted) => significant(deleted.text));
  return sideHunks
    .filter((hunk) => hunk.added.length === 0)
    .flatMap((hunk) => hunk.removed)
    .filter((deleted) => significant(deleted.text));
}

/** How often each trimmed line occurs. */
function counts(texts: readonly string[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const text of texts) count.set(text, (count.get(text) ?? 0) + 1);
  return count;
}

/**
 * The base span a hunk edits, as half-open `[from, to)`. An insertion
 * (no removed lines) sits between base lines, as an empty span.
 */
function span({ oldStart, oldCount }: Hunk): [number, number] {
  return oldCount === 0
    ? [oldStart + 1, oldStart + 1]
    : [oldStart, oldStart + oldCount];
}

/** Whether two hunks edit overlapping base spans or insert at one point. */
function overlapping(a: Hunk, b: Hunk): boolean {
  const [aFrom, aTo] = span(a);
  const [bFrom, bTo] = span(b);
  const sameInsertion = aFrom === aTo && bFrom === bTo && aFrom === bFrom;
  return sameInsertion || (aFrom < bTo && bFrom < aTo);
}

/**
 * The additions of `side` that `other` does not also make. A line both
 * sides add in edits at the same base position is shared and counts once,
 * also when only part of the edits match; each of `other`'s added lines
 * can share at most one of `side`'s. Edits at different positions never
 * share lines.
 */
function unsharedAdditions(side: readonly Hunk[], other: readonly Hunk[]) {
  const pools = other.map((hunk) => ({
    hunk,
    left: counts(hunk.added.map(({ text }) => text.trim())),
  }));
  const unshared: string[] = [];
  for (const hunk of side)
    for (const { text: raw } of hunk.added) {
      const text = raw.trim();
      const pool = pools.find(
        ({ hunk: theirs, left }) =>
          (left.get(text) ?? 0) > 0 && overlapping(hunk, theirs),
      );
      if (pool === undefined) unshared.push(text);
      else pool.left.set(text, (pool.left.get(text) ?? 0) - 1);
    }
  return counts(unshared);
}

/**
 * Where base line `line`, which no hunk removes, sits in the side the
 * hunks lead to: shifted by every hunk that ends before it.
 */
function shifted(line: number, sideHunks: readonly Hunk[]): number {
  let shift = 0;
  for (const hunk of sideHunks) {
    const end =
      hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart + hunk.oldCount - 1;
    if (end < line) shift += hunk.newCount - hunk.oldCount;
  }
  return line + shift;
}

/**
 * The significant lines `resolved` brings back that one side deleted
 * relative to the base while the other side left them unchanged. Lines are
 * matched by occurrence, not by text alone: a deleted occurrence counts
 * only when the other side left that same base line unchanged, and a text
 * counts as restored only as often as `resolved` holds more copies than
 * the merge leaves (the other side's copies, less the deleted ones, plus
 * the deleting side's additions the other side does not share). Their
 * line numbers are in the other side's version of the file.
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
  const present = counts(lines(resolved).map((line) => line.trim()));
  const restored: Restored[] = [];
  for (const side of ["ours", "theirs"] as const) {
    const other: SideName = side === "ours" ? "theirs" : "ours";
    const otherBlob = stages[other];
    if (otherBlob === null || stages.base === null) continue;
    const sideBlob = stages[side];
    const sideHunks =
      sideBlob === null ? null : hunks(root, stages.base, sideBlob);
    const deleted = deletedLines(root, stages.base, sideHunks);
    if (deleted.length === 0) continue;
    const otherHunks = hunks(root, stages.base, otherBlob);
    const changed = new Set(
      otherHunks.flatMap((hunk) => hunk.removed.map((r) => r.line)),
    );
    const unchanged = Map.groupBy(
      deleted.filter(({ line }) => !changed.has(line)),
      ({ text }) => text,
    );
    if (unchanged.size === 0) continue;
    const kept = counts(
      lines(readBlob(root, otherBlob)).map((line) => line.trim()),
    );
    const added = unsharedAdditions(sideHunks ?? [], otherHunks);
    unchanged.forEach((baseLines, text) => {
      const merged =
        (kept.get(text) ?? 0) - baseLines.length + (added.get(text) ?? 0);
      const extra = Math.min(
        baseLines.length,
        (present.get(text) ?? 0) - merged,
      );
      baseLines.slice(0, Math.max(0, extra)).forEach(({ line }) => {
        restored.push({ side, other, line: shifted(line, otherHunks), text });
      });
    });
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
