/**
 * What a Markdown text shows: its lines outside fenced code and HTML
 * comments, and, for a reader that acts on a phrase, outside inline code as
 * well. Pure text, for every reader of a pull request's description.
 */

const FENCE = /^( *)(`{3,}|~{3,})/;
export const HEADING_LINE = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
export const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;
export const BOX = /^\[([ xX])\]\s*(.*)$/;
export const BREAK = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;

/** A line's indent, a tab counted as four spaces. */
export const indentOf = (line: string): number =>
  /^\s*/.exec(line.replace(/\t/g, "    "))?.[0].length ?? 0;

/** The fence marker a line opens or closes, at most three spaces in from `base`, the column of the list item that holds it (0 outside a list); `undefined` for another line. */
function fenceOf(line: string, base: number): string | undefined {
  const found = FENCE.exec(line.replace(/\t/g, "    "));
  return found !== null && (found[1]?.length ?? 0) <= base + 3
    ? found[2]
    : undefined;
}

/** Whether `line` closes the open fence `fence`: its own marker, as long, and nothing after it. */
function closesFence(line: string, fence: string, base: number): boolean {
  const marker = fenceOf(line, base);
  return (
    marker !== undefined &&
    marker[0] === fence[0] &&
    marker.length >= fence.length &&
    line.slice(line.indexOf(marker) + marker.length).trim() === ""
  );
}

/** The column where the text of the list item on `line` begins; 0 for a line that is no item. */
function contentColumn(line: string): number {
  const item = /^(\s*)(?:[-*+]|\d+[.)])\s+/.exec(line.replace(/\t/g, "    "));
  return item?.[0].length ?? 0;
}

/** The column of the list item holding the line after `line`, given `base` before it: an item sets its own, an unindented paragraph ends the list, any other line keeps it. */
function listColumn(line: string, base: number): number {
  if (line.trim() === "") return base;
  const column = contentColumn(line);
  if (column > 0) return column;
  return /^\s/.test(line) ? base : 0;
}

/** The end of the first run of exactly `n` backticks in `s` at or after `from`; -1 when there is none. */
function findRun(s: string, from: number, n: number): number {
  for (const m of s.matchAll(/`+/g))
    if (m.index >= from && m[0].length === n) return m.index + n;
  return -1;
}

/** What the reading of one line carries to the next: an HTML comment open, or a code span open (its backtick count) that a later line of the paragraph closes. */
interface Context {
  comment: boolean;
  span: number | null;
}

/** Whether a run of exactly `n` backticks closes a code span on a later line of the paragraph. */
type Lookahead = (n: number) => boolean;

/** Where the backtick run of `n` at `at` leaves the reading: past its closing run on `line`, to the line's end with the span open (`open` is its backtick count) when a later line of the paragraph closes it, or past the run alone when nothing does. */
function codeSpanAt(
  line: string,
  at: number,
  n: number,
  ahead: Lookahead,
): { end: number; open: number | null } {
  const end = findRun(line, at + n, n);
  if (end !== -1) return { end, open: null };
  if (ahead(n)) return { end: line.length, open: n };
  return { end: at + n, open: null };
}

/** Where the reading of `line` goes on from `at` inside an open comment or code span, closing it when `line` does; `line.length` and the context unchanged when it runs on, and the kept text of the span. */
function inside(
  line: string,
  at: number,
  ctx: Context,
  maskCode: boolean,
): { to: number; kept: string } {
  if (ctx.comment) {
    const close = line.indexOf("-->", at);
    if (close === -1) return { to: line.length, kept: "" };
    ctx.comment = false;
    return { to: close + 3, kept: "" };
  }
  const end = findRun(line, at, ctx.span ?? 0);
  if (end === -1)
    return {
      to: line.length,
      kept: maskCode ? " ".repeat(line.length - at) : line.slice(at),
    };
  ctx.span = null;
  return {
    to: end,
    kept: maskCode ? " ".repeat(end - at) : line.slice(at, end),
  };
}

/** What is left of `line` outside HTML comments; `ahead` looks through the later lines of its paragraph, where an open code span may close. */
function uncommented(
  line: string,
  ctx: Context,
  ahead: Lookahead,
  maskCode: boolean,
): string {
  let text = "";
  let i = 0;
  while (i < line.length) {
    if (ctx.comment || ctx.span !== null) {
      const read = inside(line, i, ctx, maskCode);
      text += read.kept;
      i = read.to;
      continue;
    }
    const re = /`+|<!--/g;
    re.lastIndex = i;
    const m = re.exec(line);
    if (m === null) return text + line.slice(i);
    text += line.slice(i, m.index);
    if (m[0] === "<!--") {
      ctx.comment = true;
      i = m.index + 4;
      continue;
    }
    const run = codeSpanAt(line, m.index, m[0].length, ahead);
    text += maskCode
      ? " ".repeat(run.end - m.index)
      : line.slice(m.index, run.end);
    i = run.end;
    ctx.span = run.open;
  }
  return text;
}

/** The fence a line opens and the column of the list item holding it: the item's own when the fence follows its marker, else `base`; `undefined` for another line. */
function fenceOpener(
  line: string,
  base: number,
): { marker: string; base: number } | undefined {
  const column = contentColumn(line);
  // A fence indented less than the item's text is outside the item, however recent the item.
  const held = indentOf(line) >= base ? base : 0;
  const marker =
    column > 0
      ? fenceOf(line.replace(/\t/g, "    ").slice(column), 0)
      : fenceOf(line, held);
  return marker === undefined
    ? undefined
    : { marker, base: column > 0 ? column : held };
}

/** Whether an open fence ends at `line`: its closing marker, or, in a list item, a line less indented than the item's text. */
function fenceEnds(
  line: string,
  fence: string,
  base: number,
  fenceBase: number,
): "closed" | "dedented" | "open" {
  if (closesFence(line, fence, base)) return "closed";
  return line.trim() !== "" && indentOf(line) < fenceBase ? "dedented" : "open";
}

/** Whether an item can interrupt a paragraph. An ordered list can do so only when it starts at 1. */
function interruptsParagraph(line: string): boolean {
  const item = ITEM.exec(line);
  if (item === null) return false;
  const marker = line.slice((item[1] ?? "").length).match(/^(?:[-*+]|\d+[.)])/);
  return (
    marker !== null && (!/^\d/.test(marker[0]) || /^0*1[.)]$/.test(marker[0]))
  );
}

/** Whether a line cannot continue the paragraph above it: it is blank, an interrupting list item, a heading or a fence of its own. */
function interrupts(line: string): boolean {
  return (
    line.trim() === "" ||
    interruptsParagraph(line) ||
    HEADING_LINE.test(line) ||
    BREAK.test(line) ||
    fenceOf(line, 0) !== undefined
  );
}

/** The indentation of the checkbox item `line` starts, including an ordered item that cannot interrupt an ordinary paragraph; `null` when it starts none. */
const boxItemIndent = (line: string): number | null => {
  const item = ITEM.exec(line);
  return item !== null && BOX.test(item[2] ?? "")
    ? indentOf(item[1] ?? "")
    : null;
};

/** Whether `line` ends a paragraph whose text starts at column `container` of its list item, if any. A checkbox-shaped ordered item that cannot interrupt a plain paragraph is nevertheless a new block when it lies left of that text: it belongs to the list holding the item, not to the item's paragraph. */
function endsParagraph(line: string, container: number | null): boolean {
  if (interrupts(line)) return true;
  const indent = boxItemIndent(line);
  return (
    indent !== null && (container === null ? indent === 0 : indent < container)
  );
}

/** A look through the paragraph after line `at`, stopping where a blank line, an item, a heading or a fence begins another block; nothing is copied, and no line is read unless asked. */
function paragraphAfter(
  input: readonly string[],
  at: number,
  container: number | null,
): Lookahead {
  return (n) => {
    for (let j = at + 1; j < input.length; j++) {
      const line = input[j] ?? "";
      if (endsParagraph(line, container)) return false;
      if (findRun(line, 0, n) !== -1) return true;
    }
    return false;
  };
}

/**
 * The description's lines outside fenced code and HTML comments, read in one
 * pass so that each hides the other's delimiters: a comment opener inside a
 * fence or a code span is code, and a fence inside a comment is comment. A
 * fence may be indented into the list item that holds it, or open on the
 * item's own line; a fence in an item ends with the item, at the first line
 * indented less than the item's text. A code span may run over the lines of
 * its paragraph. A comment that never closes runs to the end; a fence closes
 * only on a line of its own marker.
 */
function markdownLines(body: string, maskCode: boolean): string[] {
  const lines: string[] = [];
  const input = body.split(/\r?\n/);
  const ctx: Context = { comment: false, span: null };
  const fence: Fence = { marker: null, base: 0, itemBase: 0 };
  let paragraphContainer: number | null = null;
  for (const [i, line] of input.entries()) {
    if (skippedByFence(line, fence, ctx)) {
      // A masked fence still ends the paragraph around it.  Consumers that
      // subsequently classify indented lines must see that boundary.
      if (maskCode) lines.push("");
      continue;
    }
    if (endsParagraph(line, paragraphContainer)) ctx.span = null;
    if (!ctx.comment) fence.base = listColumn(line, fence.base);
    const item = ITEM.exec(line);
    if (item !== null) paragraphContainer = contentColumn(line);
    else if (interrupts(line)) paragraphContainer = null;
    // A line inside a code span that began above is paragraph text, never an item.
    const continued = ctx.span !== null;
    const text = uncommented(
      line,
      ctx,
      paragraphAfter(input, i, paragraphContainer),
      maskCode,
    );
    lines.push(continued ? `\\${text}` : text);
  }
  return lines;
}

/** The description's lines outside fenced code and HTML comments. Inline code remains so section readers can interpret it as ordinary text. */
export function markdownTextLines(body: string): string[] {
  return markdownLines(body, false);
}

/** The description's visible lines, with fenced, inline and indented code and HTML comments masked under the shared Markdown block rules. */
export function markdownVisibleTextLines(body: string): string[] {
  return markdownLines(body, true);
}

/** The fence being read: its marker (`null` outside one), the column of the list item holding the line, and the column of the item holding the fence, which a less indented line ends the fence with. */
interface Fence {
  marker: string | null;
  base: number;
  itemBase: number;
}

/** Whether `line` is fenced code or a fence's own line, updating `fence` as the line opens or closes one; a line that ends the fence by dedent is read as any other. */
function skippedByFence(line: string, fence: Fence, ctx: Context): boolean {
  if (fence.marker !== null) {
    const ends = fenceEnds(line, fence.marker, fence.base, fence.itemBase);
    if (ends !== "open") fence.marker = null;
    if (ends !== "dedented") return true;
  }
  const opener = ctx.comment ? undefined : fenceOpener(line, fence.base);
  if (opener === undefined) return false;
  fence.marker = opener.marker;
  fence.base = fence.itemBase = opener.base;
  return true;
}
