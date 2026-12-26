// Scope: CommonMark link reference definitions and the shortcut and
// collapsed reference labels that resolve to a code-labeled definition, plus
// the source-line helpers the code scanner shares with them.

import {
  type ContainerPrefix,
  exitsContainer,
  findLineIndex,
  isClosingFenceLine,
  leadingBackslashes,
  MARKDOWN_OPTIONS,
  MAX_LABEL_LEN,
  mergeRanges,
  parseContainerPrefix,
  QUOTE_MARKERS,
  reqToStacks,
  type SourceLine,
  utf8Bytes,
} from "./markdown-marks.ts";
const ATX_OR_RULE = /^(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;
const SETEXT_UNDERLINE = /^(?:=+|-+)[ \t]*$/;
const HTML_BLOCKS: readonly [RegExp, readonly string[]][] = [
  [
    /^<(?:pre|script|style|textarea)(?:[\s>]|$)/i,
    ["</pre>", "</script>", "</style>", "</textarea>"],
  ],
  [/^<!--/, ["-->"]],
  [/^<\?/, ["?>"]],
  [/^<![A-Za-z]/, [">"]],
  [/^<!\[CDATA\[/, ["]]>"]],
];
const LABEL_LINE_BREAK = /\r?\n|\r/g;
const PROBE_HREF_PREFIX = "#jig-ref-";
const PROBE_HREF_RE = /^#jig-ref-(\d+)$/;
const PROBE_PARA_RE = /^p(\d+) /;

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) > 0x7f) return true;
  return false;
}

export interface LinkDef {
  rawTail: string;
  labelStart: number;
  labelEnd: number;
}

export interface RefLabel {
  labelStart: number;
  labelEnd: number;
  key: string;
  def: LinkDef;
}

export interface LinkRefs {
  defs: Map<string, LinkDef>;
  defList: LinkDef[];
  defLabels: [number, number][];
  labels: RefLabel[];
  fullRefLabels: RefLabel[];
  openFenceReqs: Map<number, number[]>;
  indentedCodeReqs: Map<number, number[]>;
}

interface ParsedLinkDef {
  def: LinkDef;
  endLine: number;
  key: string;
}

interface LinkDefBrackets {
  labelStart: number;
  labelEnd: number;
  closeBracket: number;
}

interface DestinationStart {
  curLine: number;
  curText: string;
  pos: number;
}

interface LinkDefTail {
  rawTail: string;
  endLine: number;
}

interface LabelCursor {
  i: number;
  lineIndex: number;
  hasNonSpace: boolean;
}

interface DefScan {
  defs: Map<string, LinkDef>;
  defList: LinkDef[];
  defLabels: [number, number][];
  fencedRanges: [number, number][];
  defRanges: [number, number][];
  openFenceReqs: Map<number, number[]>;
  indentedCodeReqs: Map<number, number[]>;
}

interface RefCandidate {
  labelStart: number;
  labelEnd: number;
  key: string;
  fullRef: boolean;
}

interface DefScanState {
  openFence: FenceOpen | undefined;
  htmlEnd: readonly string[] | undefined;
  htmlReq: number[];
  canStartDef: boolean;
  afterDef: boolean;
  quoteDepth: number;
  listStacks: number[][];
  inList: boolean;
}

interface FenceOpen {
  mark: string;
  start: number;
  req: number[];
}

interface RefHit {
  candidate?: RefCandidate;
  next: number;
}

function isEscaped(content: string, index: number): boolean {
  return leadingBackslashes(content, index) % 2 === 1;
}

export function flattenLabel(label: string): string {
  return label
    .replace(LABEL_LINE_BREAK, "\n")
    .split("\n")
    .map((line, i) => (i === 0 ? line : line.replace(QUOTE_MARKERS, "")))
    .join(" ")
    .replace(/[ \t\r\n]+/g, " ")
    .trim();
}

function normalizeLabel(label: string): string {
  return flattenLabel(label).toLowerCase();
}

function isBlankRest(text: string): boolean {
  return text.slice(parseContainerPrefix(text).end).trim() === "";
}

function skipHorizSpace(text: string, from: number): number {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i += 1;
  return i;
}

function isLabelNewline(ch: string): boolean {
  return ch === "\r" || ch === "\n";
}

function isLabelSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function labelLinePosition(
  content: string,
  lines: SourceLine[],
  cursor: LabelCursor,
  i: number,
): LabelCursor | undefined {
  const newline = content[i] as string;
  const next = i + (newline === "\r" && content[i + 1] === "\n" ? 2 : 1);
  const nextLine = lines[cursor.lineIndex + 1];
  if (nextLine === undefined || isBlankRest(nextLine.text)) return undefined;
  return { ...cursor, i: next, lineIndex: cursor.lineIndex + 1 };
}

function labelCharStep(
  content: string,
  lines: SourceLine[],
  openBracket: number,
  cursor: LabelCursor,
): number | LabelCursor | undefined {
  const i = cursor.i;
  if (i - (openBracket + 1) > MAX_LABEL_LEN) return undefined;
  const ch = content[i] as string;
  if (ch === "\\") return { ...cursor, i: i + 2, hasNonSpace: true };
  if (ch === "[") return undefined;
  if (ch === "]") return cursor.hasNonSpace ? i : undefined;
  if (isLabelNewline(ch)) return labelLinePosition(content, lines, cursor, i);
  return {
    i: i + 1,
    lineIndex: cursor.lineIndex,
    hasNonSpace: cursor.hasNonSpace || !isLabelSpace(ch),
  };
}

function scanLinkLabel(
  content: string,
  lines: SourceLine[],
  openBracket: number,
): number | undefined {
  let cursor: LabelCursor = {
    i: openBracket + 1,
    lineIndex: findLineIndex(lines, openBracket),
    hasNonSpace: false,
  };
  while (cursor.i < content.length) {
    const step = labelCharStep(content, lines, openBracket, cursor);
    if (step === undefined) return undefined;
    if (typeof step === "number") return step;
    cursor = step;
  }
  return undefined;
}

function isDestinationSpace(code: number): boolean {
  return code <= 0x20 || code === 0x7f;
}

function escapedStep(text: string, i: number): number {
  return i + (i + 1 < text.length ? 2 : 1);
}

function parsePointyDestination(
  text: string,
  from: number,
): number | undefined {
  for (let i = from + 1; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "<") return undefined;
    if (ch === ">") return i + 1;
  }
  return undefined;
}

function plainDestinationEnd(
  text: string,
  from: number,
): { end: number; parens: number } {
  let parens = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i] as string;
    if (isDestinationSpace(ch.charCodeAt(0))) break;
    if (ch === "\\") {
      i = escapedStep(text, i);
      continue;
    }
    if (ch === "(") parens += 1;
    else if (ch === ")") {
      if (parens === 0) break;
      parens -= 1;
    }
    i += 1;
  }
  return { end: i, parens };
}

function parseDestination(text: string, from: number): number | undefined {
  if (from >= text.length) return undefined;
  if (text[from] === "<") return parsePointyDestination(text, from);
  const { end, parens } = plainDestinationEnd(text, from);
  return end > from && parens === 0 ? end : undefined;
}

function titleOpening(
  char: string | undefined,
): { opener: string; closer: string } | undefined {
  if (char === '"' || char === "'") return { opener: char, closer: char };
  if (char === "(") return { opener: char, closer: ")" };
  return undefined;
}

function nextTitleLine(
  lines: SourceLine[],
  lineIndex: number,
): { lineIndex: number; pos: number } | undefined {
  const next = lines[lineIndex + 1];
  if (next === undefined || isBlankRest(next.text)) return undefined;
  const start = QUOTE_MARKERS.exec(next.text)?.[0].length ?? 0;
  return { lineIndex: lineIndex + 1, pos: skipHorizSpace(next.text, start) };
}

function scanTitleLine(
  line: string,
  closer: string,
  start: number,
  text: string,
): { pos: number; text: string; closed: boolean } {
  let pos = start;
  let out = text;
  while (pos < line.length) {
    const ch = line[pos] as string;
    if (ch === "\\") {
      out += line.slice(pos, pos + 2);
      pos += 2;
      continue;
    }
    out += ch;
    pos += 1;
    if (ch === closer) return { pos, text: out, closed: true };
  }
  return { pos, text: out, closed: false };
}

function lineTextAt(lines: SourceLine[], index: number): string {
  return lines[index]?.text ?? "";
}

function parseTitle(
  lines: SourceLine[],
  startLine: number,
  fromInLine: number,
): { endLine: number; text: string } | undefined {
  const opening = titleOpening(lineTextAt(lines, startLine)[fromInLine]);
  if (opening === undefined) return undefined;
  let text = opening.opener;
  let lineIdx = startLine;
  let pos = fromInLine + 1;
  for (;;) {
    const line = lineTextAt(lines, lineIdx);
    const scan = scanTitleLine(line, opening.closer, pos, text);
    if (scan.closed)
      return line.slice(scan.pos).trim() === ""
        ? { endLine: lineIdx, text: scan.text }
        : undefined;
    const next = nextTitleLine(lines, lineIdx);
    if (next === undefined) return undefined;
    lineIdx = next.lineIndex;
    pos = next.pos;
    text = `${scan.text}\n`;
  }
}

function linkDefBrackets(
  content: string,
  lines: SourceLine[],
  line: SourceLine,
  contentOffset: number,
): LinkDefBrackets | undefined {
  if (line.text[contentOffset] !== "[") return undefined;
  const openBracket = line.start + contentOffset;
  const closeBracket = scanLinkLabel(content, lines, openBracket);
  if (closeBracket === undefined || content[closeBracket + 1] !== ":")
    return undefined;
  return { labelStart: openBracket + 1, labelEnd: closeBracket, closeBracket };
}

function lineContentStart(text: string): number {
  return parseContainerPrefix(text).end;
}

function destinationStart(
  lines: SourceLine[],
  closeBracket: number,
): DestinationStart | undefined {
  let curLine = findLineIndex(lines, closeBracket + 1);
  let curText = lines[curLine]?.text ?? "";
  let pos = skipHorizSpace(
    curText,
    closeBracket + 2 - (lines[curLine]?.start ?? 0),
  );
  if (pos < curText.length) return { curLine, curText, pos };
  curLine += 1;
  const next = lines[curLine];
  if (next === undefined || isBlankRest(next.text)) return undefined;
  curText = next.text;
  pos = lineContentStart(curText);
  return { curLine, curText, pos };
}

function linkDefTail(
  lines: SourceLine[],
  curLine: number,
  curText: string,
  dest: string,
  destEnd: number,
  afterDest: number,
): LinkDefTail | undefined {
  const sameLineTail = curText.slice(afterDest);
  if (sameLineTail !== "") {
    if (afterDest === destEnd) return undefined;
    const title = parseTitle(lines, curLine, afterDest);
    if (title === undefined) return undefined;
    return { rawTail: `${dest} ${title.text}`, endLine: title.endLine };
  }
  if (curLine + 1 >= lines.length) return { rawTail: dest, endLine: curLine };
  const next = lines[curLine + 1] as SourceLine;
  if (isBlankRest(next.text)) return { rawTail: dest, endLine: curLine };
  const title = parseTitle(lines, curLine + 1, lineContentStart(next.text));
  if (title === undefined) return { rawTail: dest, endLine: curLine };
  return { rawTail: `${dest} ${title.text}`, endLine: title.endLine };
}

function parseLinkDefAt(
  content: string,
  lines: SourceLine[],
  startLine: number,
  contentOffset: number,
): ParsedLinkDef | undefined {
  const line = lines[startLine] as SourceLine;
  const brackets = linkDefBrackets(content, lines, line, contentOffset);
  if (brackets === undefined) return undefined;
  const start = destinationStart(lines, brackets.closeBracket);
  if (start === undefined) return undefined;
  const destEnd = parseDestination(start.curText, start.pos);
  if (destEnd === undefined) return undefined;
  const dest = start.curText.slice(start.pos, destEnd);
  const afterDest = skipHorizSpace(start.curText, destEnd);
  const tail = linkDefTail(
    lines,
    start.curLine,
    start.curText,
    dest,
    destEnd,
    afterDest,
  );
  if (tail === undefined) return undefined;
  const key = normalizeLabel(
    content.slice(brackets.labelStart, brackets.labelEnd),
  );
  return {
    def: {
      rawTail: tail.rawTail,
      labelStart: brackets.labelStart,
      labelEnd: brackets.labelEnd,
    },
    endLine: tail.endLine,
    key,
  };
}

function popAbove(stack: number[], indent: number): boolean {
  let popped = false;
  while (stack.length > 0 && (stack.at(-1) as number) > indent) {
    stack.pop();
    popped = true;
  }
  return popped;
}

function syncListStacks(
  text: string,
  p: ContainerPrefix,
  stacks: number[][],
): number[] {
  const blank = text.slice(p.end).trim() === "";
  if (stacks.length > p.quoteDepth + 1) stacks.length = p.quoteDepth + 1;
  for (let d = 0; d <= p.quoteDepth; d++) {
    const stack = stacks[d] ?? [];
    stacks[d] = stack;
    if ((!blank || d < p.quoteDepth) && popAbove(stack, p.indentCols[d] ?? 0))
      stacks.length = d + 1;
    const added = p.listStacks[d];
    if (added !== undefined && added.length > 0) stack.push(...added);
  }
  return stacks.map((s) => s.at(-1) ?? 0);
}

function fenceMarkOf(rest: string): string | undefined {
  const ch = rest[0];
  if (ch !== "`" && ch !== "~") return undefined;
  let end = 1;
  while (rest[end] === ch) end += 1;
  if (end < 3) return undefined;
  if (ch === "`" && rest.slice(end).includes("`")) return undefined;
  return rest.slice(0, end);
}

function htmlBlockEnd(rest: string): readonly string[] | undefined {
  for (const [start, end] of HTML_BLOCKS) if (start.test(rest)) return end;
  return undefined;
}

function matchesHtmlClose(text: string, closers: readonly string[]): boolean {
  const folded = closers.length > 1 ? text.toLowerCase() : text;
  return closers.some((tag) => folded.includes(tag));
}

function isDefBoundary(rest: string): boolean {
  return rest.trim() === "" || ATX_OR_RULE.test(rest);
}

function startsNewQuote(prefix: ContainerPrefix, state: DefScanState): boolean {
  if (prefix.quoteDepth > state.quoteDepth) return true;
  for (let d = 0; d < prefix.quoteDepth; d++) {
    if ((prefix.listStacks[d]?.length ?? 0) > 0) return true;
    const req = state.listStacks[d]?.at(-1) ?? 0;
    if (req > 0 && (prefix.indentCols[d] ?? 0) < req) return true;
  }
  return false;
}

function isSetextLine(text: string, prefix: ContainerPrefix): boolean {
  if (prefix.indentedCode) return false;
  const raw =
    prefix.quoteDepth === 0
      ? text.trimStart()
      : text.slice(text.lastIndexOf(">", prefix.end) + 1).trimStart();
  return SETEXT_UNDERLINE.test(raw);
}

function interruptsParagraph(
  text: string,
  prefix: ContainerPrefix,
  rest: string,
  state: DefScanState,
): boolean {
  if (startsNewQuote(prefix, state)) return true;
  if (
    !state.canStartDef &&
    prefix.quoteDepth === state.quoteDepth &&
    isSetextLine(text, prefix)
  )
    return true;
  if (prefix.hasList) {
    return (
      state.inList ||
      prefix.interruptsWithList ||
      prefix.quoteDepth < state.quoteDepth
    );
  }
  if (rest.trim() === "") return true;
  if (prefix.indentedCode) return false;
  return (
    htmlBlockEnd(rest) !== undefined ||
    ATX_OR_RULE.test(rest) ||
    fenceMarkOf(rest) !== undefined
  );
}

function registerDef(
  content: string,
  parsed: ParsedLinkDef,
  scan: DefScan,
  lines: SourceLine[],
): void {
  const label = content.slice(parsed.def.labelStart, parsed.def.labelEnd);
  scan.defRanges.push([
    Math.max(0, parsed.def.labelStart - 1),
    (lines[parsed.endLine] as SourceLine).end,
  ]);
  if (!label.includes("`")) return;
  if (!scan.defs.has(parsed.key)) scan.defs.set(parsed.key, parsed.def);
  scan.defList.push(parsed.def);
  scan.defLabels.push([parsed.def.labelStart, parsed.def.labelEnd]);
}

function stepOpenHtml(line: SourceLine, state: DefScanState): boolean {
  if (state.htmlEnd === undefined) return false;
  const prefix = parseContainerPrefix(line.text, reqToStacks(state.htmlReq));
  if (exitsContainer(line.text, prefix, state.htmlReq)) {
    state.htmlEnd = undefined;
    state.afterDef = false;
    state.canStartDef = true;
    return false;
  }
  if (matchesHtmlClose(line.text, state.htmlEnd)) {
    state.htmlEnd = undefined;
    state.afterDef = false;
    state.canStartDef = true;
  }
  state.quoteDepth = prefix.quoteDepth;
  return true;
}

function stepStartHtml(
  rest: string,
  prefix: ContainerPrefix,
  req: number[],
  state: DefScanState,
): boolean {
  const closers = htmlBlockEnd(rest);
  if (closers === undefined) return false;
  if (matchesHtmlClose(rest, closers)) state.canStartDef = true;
  else {
    state.htmlEnd = closers;
    state.htmlReq = req;
    state.canStartDef = false;
  }
  state.quoteDepth = prefix.quoteDepth;
  return true;
}

function stepBoundaryLine(
  line: SourceLine,
  lineIndex: number,
  rest: string,
  prefix: ContainerPrefix,
  req: number[],
  state: DefScanState,
  scan: DefScan,
): boolean {
  const mark = fenceMarkOf(rest);
  if (mark !== undefined) {
    scan.openFenceReqs.set(lineIndex, req);
    state.openFence = { mark, start: line.start, req };
    state.quoteDepth = prefix.quoteDepth;
    return true;
  }
  if (
    !state.canStartDef &&
    prefix.quoteDepth === state.quoteDepth &&
    isSetextLine(line.text, prefix)
  ) {
    state.canStartDef = true;
    return true;
  }
  if (isDefBoundary(rest)) {
    state.canStartDef = true;
    state.quoteDepth = prefix.quoteDepth;
    return true;
  }
  return false;
}

function updateContainerState(
  prefix: ContainerPrefix,
  req: number[],
  state: DefScanState,
  newQuote: boolean,
): void {
  const startsList =
    prefix.hasList &&
    ((state.canStartDef && !state.afterDef) ||
      state.inList ||
      prefix.interruptsWithList ||
      prefix.quoteDepth < state.quoteDepth);
  if (newQuote || startsList) state.canStartDef = true;
  state.quoteDepth = prefix.quoteDepth;
  state.inList = req.some((r) => r > 0);
}

interface DefStep {
  line: SourceLine;
  i: number;
  rest: string;
  prefix: ContainerPrefix;
  req: number[];
  newQuote: boolean;
  lazyAfterDef: boolean;
}

function stepSpecialBlock(
  step: DefStep,
  state: DefScanState,
  scan: DefScan,
): boolean {
  const { line, i, rest, prefix, req, newQuote, lazyAfterDef } = step;
  if (prefix.indentedCode) {
    if (lazyAfterDef) return false;
    scan.indentedCodeReqs.set(i, req);
    state.afterDef = false;
    updateContainerState(prefix, req, state, newQuote);
    return true;
  }
  if (
    !stepStartHtml(rest, prefix, req, state) &&
    !stepBoundaryLine(line, i, rest, prefix, req, state, scan)
  )
    return false;
  state.afterDef = false;
  state.inList = req.some((r) => r > 0);
  return true;
}

function stepDefLine(
  content: string,
  lines: SourceLine[],
  i: number,
  state: DefScanState,
  scan: DefScan,
): number {
  const line = lines[i] as SourceLine;
  if (stepOpenHtml(line, state)) return i;
  const prefix = parseContainerPrefix(line.text, state.listStacks);
  const rest = line.text.slice(prefix.end);
  const newQuote = startsNewQuote(prefix, state);
  const interrupts = interruptsParagraph(line.text, prefix, rest, state);
  if (!state.canStartDef && !interrupts) return i;
  const lazyAfterDef = state.afterDef && !interrupts;
  if (lazyAfterDef && prefix.hasList) {
    state.afterDef = false;
    state.canStartDef = false;
    return i;
  }
  const req = lazyAfterDef
    ? state.listStacks.map((stack) => stack.at(-1) ?? 0)
    : syncListStacks(line.text, prefix, state.listStacks);
  const step = { line, i, rest, prefix, req, newQuote, lazyAfterDef };
  if (stepSpecialBlock(step, state, scan)) return i;
  if (!lazyAfterDef) updateContainerState(prefix, req, state, newQuote);
  if (!state.canStartDef) return i;
  const parsed = parseLinkDefAt(content, lines, i, prefix.end);
  if (parsed === undefined) {
    state.afterDef = false;
    state.canStartDef = false;
    return i;
  }
  registerDef(content, parsed, scan, lines);
  state.afterDef = true;
  state.canStartDef = true;
  if (!lazyAfterDef) {
    state.quoteDepth = parseContainerPrefix(
      (lines[parsed.endLine] as SourceLine).text,
      state.listStacks,
    ).quoteDepth;
  }
  return parsed.endLine;
}

/** Advance an open fenced block; returns true when line `i` was consumed by it. */
function stepOpenFence(
  lines: SourceLine[],
  i: number,
  state: DefScanState,
  scan: DefScan,
): boolean {
  const fence = state.openFence;
  if (fence === undefined) return false;
  const line = lines[i] as SourceLine;
  const prefix = parseContainerPrefix(line.text, reqToStacks(fence.req));
  if (exitsContainer(line.text, prefix, fence.req)) {
    const prevEnd = i > 0 ? (lines[i - 1] as SourceLine).end : fence.start;
    scan.fencedRanges.push([fence.start, prevEnd]);
    state.openFence = undefined;
    state.afterDef = false;
    state.canStartDef = true;
    return false;
  }
  if (isClosingFenceLine(line.text, fence.mark, fence.req)) {
    scan.fencedRanges.push([fence.start, line.end]);
    state.openFence = undefined;
    state.afterDef = false;
    state.canStartDef = true;
    state.quoteDepth = prefix.quoteDepth;
  }
  return true;
}

function scanDefBlocks(content: string, lines: SourceLine[]): DefScan {
  const scan: DefScan = {
    defs: new Map(),
    defList: [],
    defLabels: [],
    fencedRanges: [],
    defRanges: [],
    openFenceReqs: new Map(),
    indentedCodeReqs: new Map(),
  };
  const state: DefScanState = {
    openFence: undefined,
    htmlEnd: undefined,
    htmlReq: [0],
    canStartDef: true,
    afterDef: false,
    quoteDepth: 0,
    listStacks: [[]],
    inList: false,
  };
  for (let i = 0; i < lines.length; i++) {
    if (stepOpenFence(lines, i, state, scan)) continue;
    i = stepDefLine(content, lines, i, state, scan);
  }
  if (state.openFence !== undefined)
    scan.fencedRanges.push([state.openFence.start, content.length]);
  return scan;
}

function skipRangeEnd(
  skip: [number, number][],
  cursor: { index: number },
  i: number,
): number | undefined {
  while (
    cursor.index < skip.length &&
    (skip[cursor.index] as [number, number])[1] <= i
  )
    cursor.index += 1;
  const range = skip[cursor.index];
  if (range === undefined || i < range[0] || i >= range[1]) return undefined;
  return range[1];
}

function refLabelAt(
  content: string,
  lines: SourceLine[],
  i: number,
): RefHit | undefined {
  if (content[i] !== "[" || isEscaped(content, i)) return undefined;
  const close = scanLinkLabel(content, lines, i);
  if (close === undefined) return undefined;
  const fullRef = i > 0 && content[i - 1] === "]" && !isEscaped(content, i - 1);
  if (!fullRef && content[close + 1] === "(") return { next: close + 1 };
  const labelStart = i + 1;
  const raw = content.slice(labelStart, close);
  if (!raw.includes("`")) return { next: close + 1 };
  return {
    candidate: {
      labelStart,
      labelEnd: close,
      key: normalizeLabel(raw),
      fullRef,
    },
    next: close + 1,
  };
}

function scanRefCandidates(
  content: string,
  lines: SourceLine[],
  skip: [number, number][],
): RefCandidate[] {
  const candidates: RefCandidate[] = [];
  const cursor = { index: 0 };
  let i = 0;
  while (i < content.length) {
    const rangeEnd = skipRangeEnd(skip, cursor, i);
    if (rangeEnd !== undefined) {
      i = rangeEnd;
      continue;
    }
    const hit = refLabelAt(content, lines, i);
    if (hit === undefined) {
      i += 1;
      continue;
    }
    if (hit.candidate !== undefined) candidates.push(hit.candidate);
    i = hit.next;
  }
  return candidates;
}

/**
 * Resolve unique flattened candidate labels against `defList` using Bun's own
 * Markdown parser so CommonMark Unicode case folding (`ß`/`STRASSE`, `ẞ`/`ss`,
 * `ς`/`Σ`, ligatures, etc.) and first-definition-wins match identically.
 */
function resolveFlatsWithBun(
  content: string,
  defList: LinkDef[],
  flats: string[],
): Map<string, LinkDef> {
  const resolved = new Map<string, LinkDef>();
  const uniqueFlats = [...new Set(flats)].filter(
    (flat) => flat !== "" && utf8Bytes(flat) <= MAX_LABEL_LEN,
  );
  if (uniqueFlats.length === 0 || defList.length === 0) return resolved;

  const defLines: string[] = [];
  const keptDefs: LinkDef[] = [];
  for (const def of defList) {
    const flat = flattenLabel(content.slice(def.labelStart, def.labelEnd));
    if (flat === "" || utf8Bytes(flat) > MAX_LABEL_LEN) continue;
    const id = keptDefs.length;
    keptDefs.push(def);
    defLines.push(`[${flat}]: ${PROBE_HREF_PREFIX}${id}`);
  }
  if (keptDefs.length === 0) return resolved;

  const probe = `${defLines.join("\n")}\n\n${uniqueFlats.map((flat, i) => `p${i} [${flat}]`).join("\n\n")}\n`;
  let matchedDef: number | undefined;
  const callbacks: Record<string, (...args: unknown[]) => string> = {
    text: (value) => (typeof value === "string" ? value : ""),
    link: (_children, meta) => {
      const href = (meta as { href?: unknown } | undefined)?.href;
      const hit = typeof href === "string" ? PROBE_HREF_RE.exec(href) : null;
      if (hit?.[1] !== undefined) matchedDef = Number(hit[1]);
      return "";
    },
    paragraph: (children) => {
      const hit =
        typeof children === "string" ? PROBE_PARA_RE.exec(children) : null;
      if (hit?.[1] !== undefined && matchedDef !== undefined) {
        const flat = uniqueFlats[Number(hit[1])];
        const def = keptDefs[matchedDef];
        if (flat !== undefined && def !== undefined) resolved.set(flat, def);
      }
      matchedDef = undefined;
      return "";
    },
  };
  Bun.markdown.render(
    probe,
    callbacks as Parameters<typeof Bun.markdown.render>[1],
    MARKDOWN_OPTIONS,
  );
  return resolved;
}

function resolveCandidates(
  content: string,
  scan: DefScan,
  candidates: RefCandidate[],
): { labels: RefLabel[]; fullRefLabels: RefLabel[] } {
  const labels: RefLabel[] = [];
  const fullRefLabels: RefLabel[] = [];
  const resolved = resolveCandidateDefs(content, scan, candidates);
  for (const candidate of candidates) {
    const def = resolved.get(candidate);
    if (def === undefined) continue;
    const entry: RefLabel = {
      labelStart: candidate.labelStart,
      labelEnd: candidate.labelEnd,
      key: candidate.key,
      def,
    };
    if (candidate.fullRef) fullRefLabels.push(entry);
    labels.push(entry);
  }
  return { labels, fullRefLabels };
}

/**
 * The definition each candidate label matches: by its normalized key when
 * every label involved is ASCII, otherwise by asking Bun's parser.
 */
function resolveCandidateDefs(
  content: string,
  scan: DefScan,
  candidates: RefCandidate[],
): Map<RefCandidate, LinkDef> {
  const resolved = new Map<RefCandidate, LinkDef>();
  if (candidates.length === 0) return resolved;
  const anyDefNonAscii = scan.defList.some((def) =>
    hasNonAscii(content.slice(def.labelStart, def.labelEnd)),
  );
  const needsBun: { candidate: RefCandidate; flat: string }[] = [];
  for (const candidate of candidates) {
    const raw = content.slice(candidate.labelStart, candidate.labelEnd);
    const useBun = anyDefNonAscii || hasNonAscii(raw);
    if (!useBun) {
      const def = scan.defs.get(candidate.key);
      if (def !== undefined) resolved.set(candidate, def);
      continue;
    }
    needsBun.push({ candidate, flat: flattenLabel(raw) });
  }
  if (needsBun.length === 0) return resolved;
  const byFlat = resolveFlatsWithBun(
    content,
    scan.defList,
    needsBun.map((item) => item.flat),
  );
  for (const { candidate, flat } of needsBun) {
    const def = byFlat.get(flat);
    if (def !== undefined) resolved.set(candidate, def);
  }
  return resolved;
}

export function collectLinkRefs(
  content: string,
  lines: SourceLine[],
): LinkRefs {
  const scan = scanDefBlocks(content, lines);
  if (scan.defList.length === 0)
    return {
      defs: scan.defs,
      defList: scan.defList,
      defLabels: scan.defLabels,
      labels: [],
      fullRefLabels: [],
      openFenceReqs: scan.openFenceReqs,
      indentedCodeReqs: scan.indentedCodeReqs,
    };
  const skip = mergeRanges([...scan.fencedRanges, ...scan.defRanges]);
  const candidates = scanRefCandidates(content, lines, skip);
  const { labels, fullRefLabels } = resolveCandidates(
    content,
    scan,
    candidates,
  );
  return {
    defs: scan.defs,
    defList: scan.defList,
    defLabels: scan.defLabels,
    labels,
    fullRefLabels,
    openFenceReqs: scan.openFenceReqs,
    indentedCodeReqs: scan.indentedCodeReqs,
  };
}
