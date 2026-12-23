/**
 * Lossless Git path unquoting, unified-0 hunk parsing, and `--raw -z` entry
 * pairing. Keeps hunk coordinates, blank lines, and rename transitions intact.
 */
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { type ChangeEdit, type HunkEdit, lineKey } from "./model.ts";

export interface RawFileEntry {
  status: string;
  path: string;
  oldPath?: string;
}

const SINGLE_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
};

function decodeEscape(inner: string, index: number, bytes: number[]): number {
  const next = inner[index + 1];
  if (next === undefined) {
    bytes.push(0x5c);
    return 1;
  }
  const octal = /^[0-7]{3}/.exec(inner.slice(index + 1));
  if (octal !== null) {
    bytes.push(Number.parseInt(octal[0], 8));
    return 4;
  }
  const mapped = SINGLE_ESCAPES[next];
  if (mapped !== undefined) {
    bytes.push(mapped);
    return 2;
  }
  bytes.push(...Buffer.from(next, "utf8"));
  return 2;
}

function unquoteCString(quoted: string): string {
  const inner = quoted.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "\\") {
      i += decodeEscape(inner, i, bytes);
      continue;
    }
    bytes.push(...Buffer.from(inner[i] as string, "utf8"));
    i++;
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(path: string, stripPrefix: boolean): string {
  if (!stripPrefix) return path;
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

/**
 * Decode a Git diff header path (`--- `, `+++ `, `rename from `, `rename to `)
 * without trimming significant filename whitespace.
 */
export function unquoteGitPath(raw: string, stripPrefix = true): string | null {
  const withoutCr = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  // Git appends a trailing tab on `---`/`+++` lines when a filename has spaces
  // or special characters; literal trailing tabs in filenames are C-quoted.
  const withoutTab = withoutCr.endsWith("\t")
    ? withoutCr.slice(0, -1)
    : withoutCr;
  if (withoutTab === "/dev/null") return null;
  const decoded =
    withoutTab.startsWith('"') && withoutTab.endsWith('"')
      ? unquoteCString(withoutTab)
      : withoutTab;
  return stripDiffPrefix(decoded, stripPrefix);
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function parseHunkHeader(line: string): HunkEdit | null {
  const match = HUNK_HEADER.exec(line);
  if (!match) return null;
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
    removed: [],
    added: [],
  };
}

interface PatchSection {
  oldPath: string | null;
  newPath: string | null;
  renameFrom: string | null;
  renameTo: string | null;
  hunks: HunkEdit[];
}

function newSection(): PatchSection {
  return {
    oldPath: null,
    newPath: null,
    renameFrom: null,
    renameTo: null,
    hunks: [],
  };
}

function applyHeaderLine(section: PatchSection, line: string): void {
  if (line.startsWith("--- ")) section.oldPath = unquoteGitPath(line.slice(4));
  else if (line.startsWith("+++ "))
    section.newPath = unquoteGitPath(line.slice(4));
  else if (line.startsWith("rename from "))
    section.renameFrom = unquoteGitPath(line.slice(12), false);
  else if (line.startsWith("rename to "))
    section.renameTo = unquoteGitPath(line.slice(10), false);
}

function applyHunkLine(hunk: HunkEdit, line: string): void {
  if (line.startsWith("+")) hunk.added.push(lineKey(line.slice(1)));
  else if (line.startsWith("-")) hunk.removed.push(lineKey(line.slice(1)));
}

function nonNullKeys(keys: readonly (bigint | null)[]): bigint[] {
  return keys.filter((k): k is bigint => k !== null);
}

function sectionToEdit(section: PatchSection): ChangeEdit | null {
  const renamed =
    section.renameFrom !== null &&
    section.renameTo !== null &&
    section.renameFrom !== section.renameTo;
  const path = section.renameTo ?? section.newPath ?? section.oldPath;
  if (path === null) return null;
  const deleted =
    !renamed && section.newPath === null && section.oldPath !== null;
  const added = section.hunks.flatMap((h) => nonNullKeys(h.added));
  const removed = section.hunks.flatMap((h) => nonNullKeys(h.removed));
  return {
    path,
    ...(renamed ? { oldPath: section.renameFrom as string } : {}),
    ...(deleted ? { deleted: true } : {}),
    added,
    removed,
    hunks: section.hunks,
  };
}

/** Parse a unified diff at `--unified=0`, preserving hunk coordinates and renames. */
export function parsePatch(patch: string): ChangeEdit[] {
  const sections: PatchSection[] = [];
  let current: PatchSection | null = null;
  let activeHunk: HunkEdit | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = newSection();
      activeHunk = null;
      sections.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("@@ ")) {
      activeHunk = parseHunkHeader(line);
      if (activeHunk !== null) current.hunks.push(activeHunk);
      continue;
    }
    if (activeHunk === null) {
      applyHeaderLine(current, line);
      continue;
    }
    if (!line.startsWith("\\")) applyHunkLine(activeHunk, line);
  }
  return sections
    .map(sectionToEdit)
    .filter((item): item is ChangeEdit => item !== null);
}

function parseRawEntryAt(
  tokens: readonly string[],
  index: number,
): { entry: RawFileEntry; next: number } {
  const header = tokens[index] ?? "";
  const status = header.slice(header.lastIndexOf(" ") + 1);
  const firstPath = tokens[index + 1];
  if (firstPath === undefined)
    throw new ExitError(
      USAGE_EXIT,
      "malformed git diff-tree --raw -z output: missing path",
    );
  if (status.startsWith("R") || status.startsWith("C")) {
    const secondPath = tokens[index + 2];
    if (secondPath === undefined)
      throw new ExitError(
        USAGE_EXIT,
        "malformed git diff-tree --raw -z output: missing rename destination",
      );
    return {
      entry: {
        status,
        path: secondPath,
        ...(status.startsWith("R") ? { oldPath: firstPath } : {}),
      },
      next: index + 3,
    };
  }
  return { entry: { status, path: firstPath }, next: index + 2 };
}

/**
 * Parse `git diff-tree --stdin --always -r --root -M --raw -z` output,
 * verifying that every expected commit OID appears in exact order.
 */
export function parseRawDiffTree(
  output: string,
  expectedShas: readonly string[],
): RawFileEntry[][] {
  if (expectedShas.length === 0) return [];
  const tokens = output.split("\0");
  if (tokens.pop() !== "")
    throw new ExitError(
      USAGE_EXIT,
      "malformed git diff-tree --raw -z output: missing NUL terminator",
    );
  const result: RawFileEntry[][] = [];
  let cursor = 0;
  for (const expectedSha of expectedShas) {
    const token = (tokens[cursor] ?? "").replace(/^\n/, "");
    if (token !== expectedSha)
      throw new ExitError(
        USAGE_EXIT,
        `git diff-tree --raw output misaligned at ${expectedSha}`,
      );
    cursor++;
    const entries: RawFileEntry[] = [];
    while (cursor < tokens.length && (tokens[cursor] ?? "").startsWith(":")) {
      const parsed = parseRawEntryAt(tokens, cursor);
      entries.push(parsed.entry);
      cursor = parsed.next;
    }
    result.push(entries);
  }
  if (cursor !== tokens.length)
    throw new ExitError(
      USAGE_EXIT,
      "malformed git diff-tree --raw -z output: trailing tokens",
    );
  return result;
}

/**
 * Merge lossless `--raw -z` entries with positioned hunks parsed from `-p`.
 * Preserves pure renames (no hunks) and lossless paths for every entry.
 */
export function mergeRawAndPatch(
  rawEntries: readonly RawFileEntry[],
  patchEdits: readonly ChangeEdit[],
): ChangeEdit[] {
  const byKey = new Map<string, ChangeEdit[]>();
  const keyOf = (path: string, oldPath?: string) => `${oldPath ?? ""}\0${path}`;
  for (const edit of patchEdits) {
    const key = keyOf(edit.path, edit.oldPath);
    const list = byKey.get(key) ?? [];
    list.push(edit);
    byKey.set(key, list);
  }
  return rawEntries.map((raw): ChangeEdit => {
    const matched =
      byKey.get(keyOf(raw.path, raw.oldPath)) ??
      byKey.get(keyOf(raw.path)) ??
      [];
    const hunks = matched.flatMap((m) => m.hunks ?? []);
    const added = matched.flatMap((m) => m.added);
    const removed = matched.flatMap((m) => m.removed);
    return {
      path: raw.path,
      ...(raw.oldPath !== undefined ? { oldPath: raw.oldPath } : {}),
      ...(raw.status === "D" ? { deleted: true } : {}),
      added,
      removed,
      hunks,
    };
  });
}
