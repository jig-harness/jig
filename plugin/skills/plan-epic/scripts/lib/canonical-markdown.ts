/**
 * Canonical Markdown normalization for `/jig:plan-epic`'s rendered
 * `## Execution Plan` section.
 *
 * Trackers rewrite saved Markdown on round-trip: bullets switch between `-`,
 * `*` and `+`, tables are reflowed with padded cells and variable-width
 * delimiter rows, brackets or line breaks inside cells are escaped, and blank
 * lines or trailing whitespace shift. Both `renderPlan` and `liveRenderHash`
 * hash the output of {@link canonicalRenderBody} so harmless tracker
 * normalization hashes identically while real edits (changed prose, changed
 * cell text, added or removed rows) change the hash.
 */

const PLANNED_LINE_RE = /^Planned \d{4}-\d\d-\d\d by \/plan-epic$/;
const BULLET_LINE_RE = /^([ \t]*)[*+-][ \t]+(.*)$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Split a pipe-table row into raw cell strings, respecting backslash escapes. */
function splitTableCells(trimmed: string): string[] {
  const inner = trimmed.slice(1, -1);
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] as string;
    if (escaped) {
      current += `\\${ch}`;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (escaped) current += "\\";
  cells.push(current);
  return cells;
}

/** Whether a trimmed line has the outer pipes of a Markdown table row. */
export function isTableLine(trimmed: string): boolean {
  if (trimmed.length < 2 || !trimmed.startsWith("|") || !trimmed.endsWith("|"))
    return false;
  // A trailing pipe preceded by an odd number of backslashes is escaped, not a cell terminator.
  let backslashes = 0;
  for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === "\\"; i--)
    backslashes++;
  return backslashes % 2 === 0;
}

function canonicalTableCell(cell: string): string {
  return (
    cell
      .trim()
      // A tracker may add or double the backslash before a bracket or pipe; any
      // run of them reads the same, so authored and re-escaped forms agree.
      .replace(/\\+([[\]|])/g, (_m, ch: string) => (ch === "|" ? "&#124;" : ch))
      .replace(/\\\\/g, "\\")
      .replace(/&#10;|<br\s*\/?>/gi, "<br>")
  );
}

/**
 * Canonical form of one Markdown table line: delimiter rows collapse to
 * `|---|---|…|` preserving column count, and content rows trim cell padding
 * and normalize tracker-escaped brackets and `<br>` breaks. Non-table lines
 * are returned unchanged.
 */
export function canonicalTableLine(line: string): string {
  const trimmed = line.trim();
  if (!isTableLine(trimmed)) return line;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return line;
  if (cells.every((c) => /^:?-{1,}:?$/.test(c.trim())))
    return `|${cells.map(() => "---").join("|")}|`;
  return `| ${cells.map(canonicalTableCell).join(" | ")} |`;
}

/**
 * A step-table row as the render hash reads it. The renderer writes entities
 * (`&amp;`) and a tracker may save them decoded (`&`) or keep them, so both
 * forms hash alike: `&`, `<` and `>` entities are decoded until the row stops
 * changing, canonicalizing the row after each decode. The pipe entity stays
 * encoded: a decoded pipe splits the row into extra columns that cannot be
 * read back, so that form must read as a hand edit (`plan-stale`) rather than
 * as current. The fixed point is deliberately looser than reading a row back,
 * which decodes exactly once: an edit that only changes escaping (`&lt;`
 * against `<`) is not detected as a hand edit. Used only for hashing.
 */
function hashTableLine(line: string): string {
  let row = canonicalTableLine(line);
  if (!/^\| \d+[a-z]* \|/.test(row)) return row;
  for (;;) {
    const next = canonicalTableLine(
      row.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&"),
    );
    if (next === row) return row;
    row = next;
  }
}

/** Visual indent width of leading whitespace (tabs count as two spaces). */
function indentWidth(ws: string): number {
  let width = 0;
  for (const ch of ws) width += ch === "\t" ? 2 : 1;
  return width;
}

/**
 * Normalize a contiguous group of bullet lines so top-level and nested `*`,
 * `+` and `-` bullets hash the same regardless of marker or indent width
 * (2 spaces vs 4 spaces vs tabs), while preserving nesting depth.
 */
function canonicalBulletBlock(rawLines: string[]): string {
  const levels: number[] = [];
  const out: string[] = [];
  for (const raw of rawLines) {
    const match = BULLET_LINE_RE.exec(raw);
    if (!match) {
      out.push(raw);
      continue;
    }
    const width = indentWidth(match[1] as string);
    const content = (match[2] as string).trimEnd();
    if (width === 0) {
      levels.length = 0;
      out.push(`- ${content}`);
      continue;
    }
    while (levels.length > 0 && (levels.at(-1) as number) > width) levels.pop();
    if (levels.length === 0 || (levels.at(-1) as number) < width)
      levels.push(width);
    out.push(`${"  ".repeat(levels.length)}- ${content}`);
  }
  return out.join("\n");
}

type GroupKind = "table" | "list" | "edgeMeta" | "quote";

function classifyLine(line: string): GroupKind | "line" {
  const trimmed = line.trim();
  if (isTableLine(trimmed)) return "table";
  if (BULLET_LINE_RE.test(line)) return "list";
  if (trimmed.startsWith("`plan-epic-edge:")) return "edgeMeta";
  if (trimmed.startsWith(">")) return "quote";
  return "line";
}

function flushGroup(
  blocks: string[],
  kind: GroupKind | null,
  lines: string[],
): void {
  if (kind === null || lines.length === 0) return;
  if (kind === "list") blocks.push(canonicalBulletBlock(lines));
  else blocks.push(lines.join("\n"));
}

function fenceClosed(
  line: string,
  fence: { char: string; len: number },
): boolean {
  const trimmed = line.trimEnd();
  const match = /^ {0,3}(`{3,}|~{3,})$/.exec(trimmed);
  return (
    match !== null &&
    (match[1] as string)[0] === fence.char &&
    (match[1] as string).length >= fence.len
  );
}

interface RenderState {
  blocks: string[];
  groupKind: GroupKind | null;
  groupLines: string[];
  fence: { char: string; len: number } | null;
  fenceLines: string[];
  strippedPlanned: boolean;
}

function flushState(s: RenderState): void {
  flushGroup(s.blocks, s.groupKind, s.groupLines);
  s.groupKind = null;
  s.groupLines = [];
}

function stepFenceLine(s: RenderState, line: string): void {
  s.fenceLines.push(line);
  if (s.fence !== null && fenceClosed(line, s.fence)) {
    s.blocks.push(s.fenceLines.join("\n"));
    s.fence = null;
    s.fenceLines = [];
  }
}

function openFence(line: string): { char: string; len: number } | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const marker = match[1] as string;
  const char = marker[0] as string;
  // CommonMark §4.5: a backtick code fence's info string cannot contain backticks.
  if (char === "`" && line.slice(match[0].length).includes("`")) return null;
  return { char, len: marker.length };
}

function stepBodyLine(s: RenderState, line: string): void {
  const opened = openFence(line);
  if (opened !== null) {
    flushState(s);
    s.fence = opened;
    s.fenceLines = [line];
    return;
  }
  const trimmed = line.trim();
  if (trimmed === "") {
    // Blank lines inside a loose list or between consecutive edge-metadata
    // lines stay within one group so blank-line drift does not split them.
    if (s.groupKind !== "list" && s.groupKind !== "edgeMeta") flushState(s);
    return;
  }
  if (!s.strippedPlanned && PLANNED_LINE_RE.test(trimmed)) {
    s.strippedPlanned = true;
    flushState(s);
    return;
  }
  const kind = classifyLine(line);
  if (kind === "line") {
    flushState(s);
    s.blocks.push(line);
    return;
  }
  if (s.groupKind !== kind) {
    flushState(s);
    s.groupKind = kind;
  }
  s.groupLines.push(kind === "table" ? hashTableLine(trimmed) : line);
}

/**
 * Canonical form of an `## Execution Plan` body (everything before its stamp
 * line). Applied identically in `renderPlan` and `liveRenderHash`.
 *
 * - Normalizes line endings (`\r\n` / `\r` → `\n`) and trims trailing spaces.
 * - Keeps fenced code blocks (`mermaid`, `execution-plan-v1`) line for line, apart from trailing whitespace, which is trimmed everywhere.
 * - Drops the first `Planned YYYY-MM-DD by /plan-epic` date line outside code
 *   fences so re-planning on another day keeps the same render hash.
 * - Canonicalizes pipe tables (padding, delimiter dashes, escaped brackets,
 *   `<br>` breaks and, in step rows, the `&`, `<` and `>` entities) and bullet lists (top-level and nested `*`/`+`/`-`,
 *   tight or loose).
 * - Joins distinct Markdown blocks with a single blank line.
 */
export function canonicalRenderBody(body: string): string {
  const state: RenderState = {
    blocks: [],
    groupKind: null,
    groupLines: [],
    fence: null,
    fenceLines: [],
    strippedPlanned: false,
  };
  for (const raw of body.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (state.fence !== null) stepFenceLine(state, line);
    else stepBodyLine(state, line);
  }
  if (state.fence !== null && state.fenceLines.length > 0)
    state.blocks.push(state.fenceLines.join("\n"));
  flushState(state);
  return state.blocks.join("\n\n");
}
