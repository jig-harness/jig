// Scope: locate and blank every code block, inline code span, and backtick
// code span inside CommonMark link reference definition labels and resolved
// full-reference link labels using CommonMark 0.31.2 + GFM (tables and
// strikethrough) source-offset tokens from the vendored micromark 4 parser.
// Preserves exact document length, line count, enclosing container markers
// (`>`, `-`, `+`, `*`, `1.`, `1)`), and `\n`/`\r\n`/`\r` line endings.

import {
  type Event,
  gfmStrikethrough,
  gfmTable,
  parse,
  postprocess,
  preprocess,
  type Token,
} from "./vendor/micromark.mjs";

// A line ending, by CommonMark: LF, CRLF or a lone CR. A CR is lone only when
// no LF follows it, so backtracking can never split one CRLF into two endings.
export const EOL = String.raw`(?:\r\n|\r(?!\n)|\n)`;

/** The CommonMark+GFM options shared `Bun.markdown` readers parse with. */
export const MARKDOWN_OPTIONS: Bun.markdown.Options = {
  tables: true,
  strikethrough: true,
  tasklists: false,
};

/** Every node kind a `Bun.markdown.render` callback table handles besides `text`. */
export const RENDER_KINDS = [
  "heading",
  "paragraph",
  "blockquote",
  "code",
  "list",
  "listItem",
  "hr",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "html",
  "strong",
  "emphasis",
  "link",
  "image",
  "codespan",
  "strikethrough",
] as const;

type Span = readonly [start: number, end: number];

interface ActiveLabel {
  segments: Span[];
  cursor: number;
  end: number;
  containerDepth: number;
}

interface WalkState {
  ranges: Span[];
  pendingIndentedSpans: Span[];
  fencedDepth: number;
  indentedDepth: number;
  codeTextDepth: number;
  activeLabel: ActiveLabel | undefined;
  lastExit: Token | undefined;
}

const COULD_HAVE_CODE = /[`\t]|~~~| {4}/;
const NON_EOL = /[^\r\n]/g;
const NON_SPACE = /\S/;
const PARSE_OPTIONS = { extensions: [gfmTable(), gfmStrikethrough()] };
const LABEL_TEXT_PARSER = parse();
const CONTAINER_PREFIX = new Set([
  "blockQuotePrefix",
  "listItemIndent",
  "listItemPrefix",
]);
const FENCED_PART = new Set(["codeFencedFence", "codeFlowValue", "linePrefix"]);
const CODE_TEXT_PART = new Set([
  "codeTextSequence",
  "codeTextData",
  "codeTextPadding",
]);
const LABEL_STRING = new Set(["definitionLabelString", "referenceString"]);

export function projectSpan(
  segments: readonly Span[],
  start: number,
  end: number,
  out: Span[],
): void {
  let pos = 0;
  for (const [segStart, segEnd] of segments) {
    const segLen = segEnd - segStart;
    const overlapStart = Math.max(start, pos);
    const overlapEnd = Math.min(end, pos + segLen);
    if (overlapStart < overlapEnd)
      out.push([
        segStart + (overlapStart - pos),
        segStart + (overlapEnd - pos),
      ]);
    pos += segLen;
    if (pos >= end) break;
  }
}

function flattenSegments(content: string, segments: readonly Span[]): string {
  const first = segments[0];
  if (segments.length === 1 && first !== undefined)
    return content.slice(first[0], first[1]);
  return segments.map(([s, e]) => content.slice(s, e)).join("");
}

function collectLabelCodeSpans(
  content: string,
  segments: readonly Span[],
  out: Span[],
): void {
  if (segments.length === 0) return;
  const flat = flattenSegments(content, segments);
  if (!flat.includes("`")) return;
  const bom = flat.charCodeAt(0) === 0xfeff ? 1 : 0;
  const events = postprocess(
    LABEL_TEXT_PARSER.text().write(preprocess()(flat, "utf8", true)),
  );
  for (const [kind, token] of events)
    if (kind === "enter" && token.type === "codeText")
      projectSpan(
        segments,
        token.start.offset + bom,
        token.end.offset + bom,
        out,
      );
}

function flushPendingIndented(state: WalkState): void {
  for (const span of state.pendingIndentedSpans) state.ranges.push(span);
  state.pendingIndentedSpans.length = 0;
}

function enterIndented(
  state: WalkState,
  content: string,
  type: string,
  start: number,
  end: number,
): void {
  if (type === "linePrefix") {
    state.pendingIndentedSpans.push([start, end]);
    return;
  }
  if (type !== "codeFlowValue") return;
  if (!NON_SPACE.test(content.slice(start, end))) {
    state.pendingIndentedSpans.push([start, end]);
    return;
  }
  flushPendingIndented(state);
  state.ranges.push([start, end]);
}

function enterLabelPrefix(
  label: ActiveLabel,
  start: number,
  end: number,
): void {
  if (label.containerDepth === 0) {
    if (start > label.cursor) label.segments.push([label.cursor, start]);
    label.cursor = end;
  }
  label.containerDepth++;
}

function handleEnterInside(
  state: WalkState,
  content: string,
  type: string,
  start: number,
  end: number,
): void {
  if (state.fencedDepth > 0) {
    if (FENCED_PART.has(type)) state.ranges.push([start, end]);
    return;
  }
  if (state.indentedDepth > 0) {
    enterIndented(state, content, type, start, end);
    return;
  }
  if (state.codeTextDepth > 0) {
    if (CODE_TEXT_PART.has(type)) state.ranges.push([start, end]);
    return;
  }
  if (state.activeLabel !== undefined && CONTAINER_PREFIX.has(type))
    enterLabelPrefix(state.activeLabel, start, end);
}

function handleEnter(
  state: WalkState,
  content: string,
  token: Token,
  start: number,
  end: number,
  bom: number,
): void {
  const { type } = token;
  if (type === "codeFenced") {
    const prev = state.lastExit;
    if (prev?.type === "linePrefix" && prev.end.offset === token.start.offset)
      state.ranges.push([prev.start.offset + bom, prev.end.offset + bom]);
    state.fencedDepth++;
    return;
  }
  if (type === "codeIndented") {
    state.indentedDepth++;
    state.pendingIndentedSpans = [];
    return;
  }
  if (type === "codeText") {
    state.codeTextDepth++;
    return;
  }
  if (LABEL_STRING.has(type)) {
    state.activeLabel = { segments: [], cursor: start, end, containerDepth: 0 };
    return;
  }
  handleEnterInside(state, content, type, start, end);
}

function handleExit(state: WalkState, content: string, token: Token): void {
  state.lastExit = token;
  const { type } = token;
  if (type === "codeFenced") {
    state.fencedDepth--;
    return;
  }
  if (type === "codeIndented") {
    state.indentedDepth--;
    state.pendingIndentedSpans = [];
    return;
  }
  if (type === "codeText") {
    state.codeTextDepth--;
    return;
  }
  const label = state.activeLabel;
  if (label === undefined) return;
  if (CONTAINER_PREFIX.has(type)) {
    label.containerDepth--;
  } else if (LABEL_STRING.has(type)) {
    if (label.end > label.cursor)
      label.segments.push([label.cursor, label.end]);
    collectLabelCodeSpans(content, label.segments, state.ranges);
    state.activeLabel = undefined;
  }
}

function collectCodeSpans(
  content: string,
  events: readonly Event[],
  bom: number,
): Span[] {
  const state: WalkState = {
    ranges: [],
    pendingIndentedSpans: [],
    fencedDepth: 0,
    indentedDepth: 0,
    codeTextDepth: 0,
    activeLabel: undefined,
    lastExit: undefined,
  };
  for (const [kind, token] of events) {
    if (kind === "enter")
      handleEnter(
        state,
        content,
        token,
        token.start.offset + bom,
        token.end.offset + bom,
        bom,
      );
    else handleExit(state, content, token);
  }
  return state.ranges;
}

function applyBlanks(content: string, ranges: Span[]): string {
  if (ranges.length === 0) return content;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    const s = Math.max(start, cursor);
    if (s >= end) continue;
    if (s > cursor) parts.push(content.slice(cursor, s));
    parts.push(content.slice(s, end).replace(NON_EOL, " "));
    cursor = end;
  }
  if (cursor < content.length) parts.push(content.slice(cursor));
  return parts.join("");
}

/**
 * Replace every code block, inline code span, and backtick code span inside a
 * link reference definition label or resolved full-reference link label with
 * ASCII spaces, preserving exact length, container markers, and line endings.
 */
export function blankCode(content: string): string {
  if (!COULD_HAVE_CODE.test(content)) return content;
  const bom = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  const events = postprocess(
    parse(PARSE_OPTIONS)
      .document()
      .write(preprocess()(content, "utf8", true)),
  );
  return applyBlanks(content, collectCodeSpans(content, events, bom));
}
