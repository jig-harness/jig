/**
 * What a pull request's description asserts, for the readers that act on a
 * phrase in it (`Closes <key>`, `Part of <key>`): its text without what only
 * shows text, and what separates the keys of a list after such a phrase. The
 * follow-up's facts and the Hub's publisher both read a description through
 * this module, so neither acts on a phrase that the other does not see.
 */
import { markdownVisibleTextLines } from "./markdown-text.ts";

/** Between two keys of a list: a comma (optionally followed by `and`), `&`, or `and`, on one line. */
export const KEY_LIST_SEPARATOR =
  "(?:[ \\t]*,[ \\t]*(?:and[ \\t]+)?|[ \\t]*&[ \\t]*|[ \\t]+and[ \\t]+)";

/** A run of backticks at `at`, or an empty string when none starts there. */
function backtickRun(line: string, at: number): string {
  return /^`+/.exec(line.slice(at))?.[0] ?? "";
}

/** The end of the next run of exactly `run.length` backticks at or after `from`, or -1: a longer or shorter run does not close the span. */
function closingRunEnd(line: string, from: number, run: string): number {
  for (const m of line.matchAll(/`+/g))
    if (m.index >= from && m[0].length === run.length)
      return m.index + run.length;
  return -1;
}

/** Whether a code span opened on `at` can close later in its paragraph. */
function spanContinues(
  lines: readonly string[],
  at: number,
  run: string,
): boolean {
  for (let i = at + 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/^(?: {0,3}>[ \t]?)+/, "");
    if (
      line.trim() === "" ||
      /^ {0,3}(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|`{3,}|~{3,}|(?:[-*+]|0*1[.)])\s)/.test(
        line,
      )
    )
      return false;
    for (let column = 0; column < line.length; ) {
      const found = backtickRun(line, column);
      if (found === "") {
        column++;
        continue;
      }
      if (found.length === run.length) return true;
      column += found.length;
    }
  }
  return false;
}

/** One position inside an HTML comment: the next one, or past its closing marker. */
function stepComment(
  line: string,
  at: number,
  state: { comment: boolean },
): number {
  if (!line.startsWith("-->", at)) return at + 1;
  state.comment = false;
  return at + 3;
}

/** One position inside a multiline inline-code span: past a closing run, or past a run that does not close it. */
function stepSpan(
  line: string,
  at: number,
  state: { span: string | null },
): number {
  const run = backtickRun(line, at);
  if (run.length === state.span?.length) state.span = null;
  return at + Math.max(run.length, 1);
}

/** One position of visible text: it may open a comment or an inline-code span. */
function stepText(
  lines: readonly string[],
  lineIndex: number,
  at: number,
  state: { comment: boolean; span: string | null },
): number {
  const line = lines[lineIndex] ?? "";
  if (line.startsWith("<!--", at)) {
    state.comment = true;
    return at + 4;
  }
  if (line[at] !== "`") return at + 1;
  const run = backtickRun(line, at);
  const close = closingRunEnd(line, at + run.length, run);
  if (close !== -1) return close;
  if (spanContinues(lines, lineIndex, run)) state.span = run;
  return at + run.length;
}

/** Advance HTML-comment and multiline-inline-code state before normalizing quote containers. */
function commentState(
  lines: readonly string[],
  lineIndex: number,
  state: { comment: boolean; span: string | null },
): void {
  const line = lines[lineIndex] ?? "";
  for (let at = 0; at < line.length; ) {
    if (state.comment) at = stepComment(line, at, state);
    else if (state.span !== null) at = stepSpan(line, at, state);
    else at = stepText(lines, lineIndex, at, state);
  }
}

/** The blockquote markers opening a line: how many there are and how long the prefix is. */
function quotePrefix(line: string): { depth: number; length: number } {
  let depth = 0;
  let at = 0;
  for (;;) {
    let next = at;
    while (next < at + 3 && line[next] === " ") next++;
    if (line[next] !== ">") break;
    next++;
    if (line[next] === " " || line[next] === "\t") next++;
    at = next;
    depth++;
  }
  return { depth, length: at };
}

/** An open fence: its marker, the quote depth it opened at, and the column of the list item holding it (0 outside a list), which a less indented line ends it with. */
type Fence = { marker: string; quoteDepth: number; base: number };

/** A line's indent, a tab counted as four spaces. */
function indentOf(text: string): number {
  return /^\s*/.exec(text.replace(/\t/g, "    "))?.[0].length ?? 0;
}

/** Whether a line closes the open fence: the same character, at most three spaces past its list item's text, at least as long, and nothing after it. */
function closesFence(text: string, fence: Fence): boolean {
  let start = 0;
  while (start < fence.base + 3 && text[start] === " ") start++;
  const char = text[start];
  if (char !== fence.marker[0]) return false;
  let end = start;
  while (text[end] === char) end++;
  return end - start >= fence.marker.length && text.slice(end).trim() === "";
}

/** The fence a line opens, if it does; a bare fence indented at least to the enclosing list item's text belongs to that item. */
function openedFence(
  text: string,
  quoteDepth: number,
  listColumn: number,
): Fence | null {
  const open = /^( {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+| {0,3})(`{3,}|~{3,})/.exec(
    text,
  );
  return open === null
    ? null
    : {
        marker: open[2] ?? "",
        quoteDepth,
        base:
          open[1]?.trim() === ""
            ? indentOf(open[1] ?? "") >= listColumn
              ? listColumn
              : 0
            : (open[1]?.length ?? 0),
      };
}

/** The column of the text of the list item a line starts or continues, 0 once a less indented line ends the item; a line inside an HTML comment changes nothing. */
function listColumnAfter(
  text: string,
  column: number,
  inComment: boolean,
): number {
  if (inComment) return column;
  const item = /^( {0,3})([-*+]|\d{1,9}[.)])( +)\S/.exec(
    text.replace(/\t/g, "    "),
  );
  if (item !== null)
    return (
      (item[1]?.length ?? 0) + (item[2]?.length ?? 0) + (item[3]?.length ?? 0)
    );
  return text.trim() !== "" && indentOf(text) < column ? 0 : column;
}

/** Whether a line leaves the container holding the open fence: a shallower quote, or a line less indented than the list item's text. */
function leavesContainer(
  fence: Fence,
  line: string,
  prefix: { depth: number; length: number },
): boolean {
  if (prefix.depth < fence.quoteDepth) return true;
  const held = fence.quoteDepth === 0 ? line : line.slice(prefix.length);
  return fence.base > 0 && held.trim() !== "" && indentOf(held) < fence.base;
}

/** Remove blockquote containers before the shared reader sees their Markdown, without changing a quote that is literal text inside a top-level fence or comment. */
function withoutBlockquoteContainers(body: string): string {
  let fence = null as Fence | null;
  const state = { comment: false, span: null as string | null };
  const visible: string[] = [];
  let listColumn = 0;
  const lines = body.split(/\r?\n/);
  for (const [lineIndex, line] of lines.entries()) {
    const prefix = quotePrefix(line);
    if (fence !== null && leavesContainer(fence, line, prefix)) {
      visible.push(fence.marker);
      fence = null;
    }
    const literal: boolean = fence?.quoteDepth === 0;
    const text: string = literal ? line : line.slice(prefix.length);
    if (fence !== null) {
      if (closesFence(text, fence)) fence = null;
      visible.push(text);
      continue;
    }
    visible.push(text);
    listColumn = listColumnAfter(text, listColumn, state.comment);
    fence = state.comment ? null : openedFence(text, prefix.depth, listColumn);
    if (fence === null) commentState(lines, lineIndex, state);
  }
  return visible.join("\n");
}

/** Mask indented code after the shared reader has established Markdown's container and paragraph boundaries. */
function withoutIndentedCode(body: string): string {
  let paragraph = false;
  return body
    .split("\n")
    .map((line) => {
      if (line.trim() === "") {
        paragraph = false;
        return line;
      }
      const indentation =
        /^\s*/.exec(line.replace(/\t/g, "    "))?.[0].length ?? 0;
      if (indentation >= 4 && !paragraph) return " ";
      paragraph =
        /^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(line) ||
        !/^ {0,3}(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$)/.test(line);
      return line;
    })
    .join("\n");
}

/** A description without what only shows text: code blocks, inline code and HTML comments. */
export function assertedText(body: string): string {
  return withoutIndentedCode(
    markdownVisibleTextLines(withoutBlockquoteContainers(body)).join("\n"),
  );
}

/** An asserted description with quoted examples excluded from actionable reference lines. */
export function assertedUnquotedText(body: string): string {
  return assertedText(
    body
      .split(/\r?\n/)
      .map((line) => (quotePrefix(line).depth > 0 ? "" : line))
      .join("\n"),
  );
}
