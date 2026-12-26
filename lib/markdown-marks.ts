// Scope: Private Use Area markers and outline-preserving binary halving shared
// by Markdown readers that recover source offsets from `Bun.markdown.render`.

// Blockquote and list-item markers before a fence. Each whitespace run belongs
// to exactly one `[ \t]*` (a list marker only looks ahead at its space), so a
// failing suffix backtracks through one split of the prefix, not exponentially
// many.
export const CONTAINERS = String.raw`(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*`;
export const FENCE_LINE = new RegExp(
  String.raw`^${CONTAINERS}(\`{3,}|~{3,})(.*)$`,
);
// The blockquote markers at a line's start, which blanking keeps so a blanked
// quoted block still separates the prose around it.
export const QUOTE_MARKERS = /^(?:[ \t]*>)*/;
export const QUOTE_PREFIX_STRIP = /^(?:[ \t]*>[ \t]?)+/;
const LIST_INDENT_PREFIX = /^([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)/;
export const MAX_LABEL_LEN = 999;
/** The CommonMark+GFM options every shared Markdown reader parses with. */
export const MARKDOWN_OPTIONS: Bun.markdown.Options = {
  tables: true,
  strikethrough: true,
  tasklists: false,
};
const UTF8_ENCODER = new TextEncoder();

export function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export interface SourceLine {
  start: number;
  end: number;
  text: string;
}

export function findLineIndex(lines: SourceLine[], offset: number): number {
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((lines[mid]?.start ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

export function leadingBackslashes(content: string, index: number): number {
  let count = 0;
  for (let p = index - 1; p >= 0 && content[p] === "\\"; p--) count++;
  return count;
}

export function countQuotes(text: string, end = text.length): number {
  let depth = 0;
  for (let i = 0; i < end; i++) if (text[i] === ">") depth += 1;
  return depth;
}

function columnWidth(text: string): number {
  let col = 0;
  for (const ch of text) col += ch === "\t" ? 4 - (col % 4) : 1;
  return col;
}

export function leadingColumn(text: string): number {
  let col = 0;
  for (const ch of text) {
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

export function listIndentAfterQuotes(text: string): number {
  const afterQuotes = text.replace(QUOTE_PREFIX_STRIP, "");
  const m = LIST_INDENT_PREFIX.exec(afterQuotes);
  return m?.[1] === undefined ? 0 : columnWidth(m[1]);
}

export function fenceQuoteDepth(text: string): number {
  const match = FENCE_LINE.exec(text);
  if (!match?.[1]) return 0;
  return countQuotes(text, text.indexOf(match[1]));
}

export function fenceListIndent(text: string): number {
  const match = FENCE_LINE.exec(text);
  if (!match?.[1]) return 0;
  return listIndentAfterQuotes(text.slice(0, text.indexOf(match[1])));
}

export function isClosingFenceLine(
  text: string,
  openMark: string,
  openQuoteDepth?: number,
  openListIndent = 0,
): boolean {
  const match = FENCE_LINE.exec(text);
  if (!match) return false;
  const [, mark = "", rest = ""] = match;
  if (openQuoteDepth !== undefined && fenceQuoteDepth(text) !== openQuoteDepth)
    return false;
  if (
    openListIndent > 0 &&
    leadingColumn(text.replace(QUOTE_PREFIX_STRIP, "")) < openListIndent
  )
    return false;
  return (
    mark[0] === openMark[0] &&
    mark.length >= openMark.length &&
    rest.trim() === ""
  );
}

export function mergeRanges(ranges: [number, number][]): [number, number][] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [sorted[0] as [number, number]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i] as [number, number];
    const prev = merged[merged.length - 1] as [number, number];
    if (start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** `out` with the `synthetic` definitions before it, after any byte order mark. */
export function prependDefinitions(out: string, synthetic: string[]): string {
  if (synthetic.length === 0) return out;
  const bom = out.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? out.slice(1) : out;
  return `${bom}${synthetic.join("\n")}\n\n${body}`;
}

/** Add the definition `[flat]: tail` once; an empty label adds nothing. */
export function addDefinition(
  seen: Set<string>,
  out: string[],
  flat: string,
  tail: string,
): void {
  if (flat === "" || seen.has(flat)) return;
  seen.add(flat);
  out.push(`[${flat}]: ${tail}`);
}

/** `content` with every range in `ranges` blanked to spaces, line endings kept. */
export function applyBlanks(
  content: string,
  ranges: [number, number][],
): string {
  const merged = mergeRanges(ranges);
  if (merged.length === 0) return content;
  let out = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    out += content.slice(cursor, start);
    out += content.slice(start, end).replace(/[^\r\n]/g, " ");
    cursor = end;
  }
  return out + content.slice(cursor);
}

/** A Markdown file whose places cannot be marked because it holds every PUA character. */
class UnmarkableMarkdownError extends Error {}

/** Enough Private Use Area characters to write a marker in. */
const ALPHABET_SIZE = 256;

/** The most marked renders one file gets, whatever its markers change. */
const MARKED_RENDERS = 64;

const PUA_CHARS = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;

/** Encodes, reads and strips fixed-width Private Use Area markers. */
export interface MarkerCodec {
  write: (id: number) => string;
  readStart: (text: string) => number | undefined;
  readEnd: (text: string) => number | undefined;
  readIds: (text: string) => number[];
  strip: (text: string) => string;
}

/**
 * Up to `ALPHABET_SIZE` Private Use Area characters `content` does not hold,
 * from the Basic Multilingual Plane's area and then planes 15 and 16.
 */
export function markAlphabet(content: string): string[] {
  const held = new Set(content.match(PUA_CHARS));
  const marks: string[] = [];
  for (const [first, last] of [
    [0xe000, 0xf8ff],
    [0xf0000, 0xffffd],
    [0x100000, 0x10fffd],
  ] as const)
    for (let code = first; code <= last; code++) {
      const mark = String.fromCodePoint(code);
      if (!held.has(mark)) marks.push(mark);
      if (marks.length === ALPHABET_SIZE) return marks;
    }
  return marks;
}

/**
 * Fixed-width markers for `count` places, written in `digits` (Private Use
 * Area characters the file does not hold), with readers for a marker at a
 * string's start or end and a stripper that removes every marker digit.
 */
export function markerCodec(
  digits: string[],
  count: number,
  unmarkableMessage: string,
): MarkerCodec {
  if (digits.length === 0 || (digits.length === 1 && count > 1))
    throw new UnmarkableMarkdownError(unmarkableMessage);
  let width = 1;
  while (digits.length ** width < count) width++;
  const values = new Map(digits.map((digit, value) => [digit, value]));
  const write = (id: number): string => {
    let text = "";
    for (let left = id, place = 0; place < width; place++) {
      text = (digits[left % digits.length] ?? "") + text;
      left = Math.floor(left / digits.length);
    }
    return text;
  };
  const decode = (chars: string[]): number | undefined => {
    if (chars.length !== width) return undefined;
    let id = 0;
    for (const ch of chars) {
      const value = values.get(ch);
      if (value === undefined) return undefined;
      id = id * digits.length + value;
    }
    return id;
  };
  const readStart = (text: string): number | undefined => {
    const chars: string[] = [];
    for (const ch of text) {
      chars.push(ch);
      if (chars.length === width) break;
    }
    return decode(chars);
  };
  const readEnd = (text: string): number | undefined =>
    decode([...text.slice(-2 * width)].slice(-width));
  const readIds = (text: string): number[] => {
    const ids: number[] = [];
    const run: string[] = [];
    for (const ch of text) {
      if (!values.has(ch)) {
        run.length = 0;
        continue;
      }
      run.push(ch);
      if (run.length === width) {
        const id = decode(run);
        if (id !== undefined) ids.push(id);
        run.length = 0;
      }
    }
    return ids;
  };
  const strip = (text: string): string =>
    [...text].filter((ch) => !values.has(ch)).join("");
  return { write, readStart, readEnd, readIds, strip };
}

/**
 * The result of `attempt` for the most places it accepts: all of `ids` when
 * it accepts them, else the places found by halving, each half tried beside
 * every place already kept, earlier ids first. Every place kept was tried in
 * one attempt with all the others, so the result is that attempt's. After
 * `MARKED_RENDERS` attempts the places not yet tried are left out, so a file
 * whose markers keep changing it costs a bounded number of renders. Undefined
 * when no attempt is accepted.
 */
export function keepOutline<T>(
  ids: number[],
  attempt: (ids: number[]) => T | undefined,
): T | undefined {
  let last: T | undefined;
  let left = MARKED_RENDERS;
  const grow = (kept: number[], trying: number[]): number[] => {
    if (trying.length === 0 || left === 0) return kept;
    left--;
    const all = [...kept, ...trying];
    const result = attempt(all);
    if (result !== undefined) {
      last = result;
      return all;
    }
    if (trying.length === 1) return kept;
    const half = Math.ceil(trying.length / 2);
    return grow(grow(kept, trying.slice(0, half)), trying.slice(half));
  };
  grow([], ids);
  return last;
}

/** Text to insert at an offset of a document. */
export interface LabelInsertion {
  at: number;
  text: string;
}

/**
 * `content` between `rangeStart` and `rangeEnd` with `insertions` written at
 * their offsets and the `trims` ranges left out.
 */
export function applyInsertionsAndTrims(
  content: string,
  insertions: LabelInsertion[],
  trims: TrimRange[],
  rangeStart = 0,
  rangeEnd = content.length,
): string {
  const sortedIns = insertions
    .filter((ins) => ins.at >= rangeStart && ins.at <= rangeEnd)
    .sort((a, b) => a.at - b.at);
  const sortedTrims = trims
    .filter((t) => t.start >= rangeStart && t.end <= rangeEnd)
    .sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = rangeStart;
  let iIdx = 0;
  let tIdx = 0;
  while (iIdx < sortedIns.length || tIdx < sortedTrims.length) {
    const ins = sortedIns[iIdx];
    const trim = sortedTrims[tIdx];
    if (ins !== undefined && (trim === undefined || ins.at <= trim.start)) {
      if (ins.at > cursor) out += content.slice(cursor, ins.at);
      out += ins.text;
      cursor = Math.max(cursor, ins.at);
      iIdx += 1;
      continue;
    }
    if (trim !== undefined) {
      if (trim.start > cursor) out += content.slice(cursor, trim.start);
      cursor = Math.max(cursor, trim.end);
      tIdx += 1;
    }
  }
  return out + content.slice(cursor, rangeEnd);
}

// A line ending, by CommonMark: LF, CRLF or a lone CR. A CR is lone only when
// no LF follows it, so backtracking can never split one CRLF into two endings.
export const EOL = String.raw`(?:\r\n|\r(?!\n)|\n)`;
const LINE_SPLIT = new RegExp(`(${EOL})`);
export const EOL_ALL = new RegExp(EOL, "g");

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

function formatMeta(
  meta: Record<string, unknown> | undefined,
  strip: (text: string) => string,
): string {
  const kept: [string, unknown][] = [];
  for (const [name, value] of Object.entries(meta ?? {})) {
    const shown = typeof value === "string" ? strip(value) : value;
    if (shown !== undefined && shown !== "") kept.push([name, shown]);
  }
  return JSON.stringify(kept);
}

export function renderStructure(markdown: string): string {
  const callbacks: Record<
    string,
    (children: string | undefined, meta?: Record<string, unknown>) => string
  > = {
    text: () => "",
  };
  for (const kind of RENDER_KINDS) {
    callbacks[kind] = (children, meta) =>
      `<${kind} ${formatMeta(meta, (t) => t)}>${children ?? ""}</${kind}>`;
  }
  callbacks.codespan = () => "<codespan/>";
  callbacks.code = (_children, meta) =>
    `<code ${JSON.stringify(typeof meta?.language === "string" ? meta.language : "")}/>`;
  return Bun.markdown.render(
    markdown,
    callbacks as Parameters<typeof Bun.markdown.render>[1],
    MARKDOWN_OPTIONS,
  );
}

export function sourceLinesOf(content: string): SourceLine[] {
  const parts = content.split(LINE_SPLIT);
  const lines: SourceLine[] = [];
  let offset = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i] ?? "";
    const ending = parts[i + 1] ?? "";
    lines.push({ start: offset, end: offset + text.length, text });
    offset += text.length + ending.length;
  }
  return lines;
}

const RAW_REF = /\0(\d+)\0/g;

export interface CodeBlock {
  text: string;
  language: string;
}

export interface CodeRender {
  outline: string;
  codes: CodeBlock[];
  spans: string[];
  seenIds: Set<number>;
}

export function renderCodePass(
  markdown: string,
  strip: (text: string) => string,
  readIds?: (text: string) => number[],
): CodeRender {
  const codes: CodeBlock[] = [];
  const spans: string[] = [];
  const seenIds = new Set<number>();
  const noteIds = (value: string): void => {
    if (!readIds) return;
    for (const id of readIds(value)) seenIds.add(id);
  };
  // CommonMark replaces U+0000 with U+FFFD before invoking callbacks, so
  // `\0<id>\0` uniquely identifies raw `text` chunks inside `codespan`/`code`.
  const raws: string[] = [];
  const resolveRaw = (rendered: string): string =>
    rendered.replace(RAW_REF, (_, id: string) => raws[Number(id)] ?? "");
  const resolveStripped = (rendered: string): string =>
    rendered.replace(RAW_REF, (_, id: string) => strip(raws[Number(id)] ?? ""));
  const callbacks: Record<
    string,
    (children: string | undefined, meta?: Record<string, unknown>) => string
  > = {
    text: (children) => {
      const value = children ?? "";
      noteIds(value);
      return `\0${raws.push(value) - 1}\0`;
    },
  };
  for (const kind of RENDER_KINDS) {
    callbacks[kind] = (children, meta) => {
      if (readIds && meta)
        for (const value of Object.values(meta))
          if (typeof value === "string") noteIds(value);
      return `<${kind} ${formatMeta(meta, strip)}>${resolveStripped(children ?? "")}</${kind}>`;
    };
  }
  callbacks.html = (children) => {
    const raw = resolveRaw(children ?? "");
    noteIds(raw);
    return `<html []>${strip(raw)}</html>`;
  };
  callbacks.codespan = (children) => {
    const raw = resolveRaw(children ?? "");
    noteIds(raw);
    spans.push(raw);
    return `<codespan>${JSON.stringify(strip(raw).trim())}</codespan>`;
  };
  callbacks.code = (children, meta) => {
    const raw = resolveRaw(children ?? "");
    noteIds(raw);
    const language = typeof meta?.language === "string" ? meta.language : "";
    noteIds(language);
    codes.push({ text: raw, language });
    return `<code ${JSON.stringify(strip(language))}>${JSON.stringify(strip(raw))}</code>`;
  };
  const outline = resolveStripped(
    Bun.markdown.render(
      markdown,
      callbacks as Parameters<typeof Bun.markdown.render>[1],
      MARKDOWN_OPTIONS,
    ),
  );
  return { outline, codes, spans, seenIds };
}

export interface TrimRange {
  start: number;
  end: number;
}

function codePointSpan(text: string, index: number): [number, number] {
  const cp = text.codePointAt(index) ?? 0;
  return [index, index + (cp > 0xffff ? 2 : 1)];
}

function inBacktickSpan(text: string): boolean[] {
  const inside = new Array<boolean>(text.length).fill(false);
  const runs = [...text.matchAll(/`+/g)].map((m) => [
    m.index,
    m.index + m[0].length,
  ]);
  for (let i = 0; i < runs.length; i++) {
    const [openStart, openEnd] = runs[i] as [number, number];
    const len = openEnd - openStart;
    for (let j = i + 1; j < runs.length; j++) {
      const [closeStart, closeEnd] = runs[j] as [number, number];
      if (closeEnd - closeStart === len) {
        for (let k = openEnd; k < closeStart; k++) inside[k] = true;
        i = j;
        break;
      }
    }
  }
  return inside;
}

const ALNUM = /[A-Za-z0-9]/;
const LETTER = /\p{L}/u;
const UNSAFE_NEIGHBOR = /[&;:@<>/.~_*\\`[\]]/;
const UNTRIMMABLE_PUNCT = /[\s\\`[\]]/;

interface LabelChar {
  start: number;
  end: number;
  ch: string;
  prev: string;
  next: string;
  /** Neither neighbour is a character that could change the label's syntax. */
  safe: boolean;
}

function* labelChars(text: string): Generator<LabelChar> {
  for (let i = 0; i < text.length; ) {
    const [start, end] = codePointSpan(text, i);
    const prev = i > 0 ? (text[i - 1] ?? "") : "";
    const next = end < text.length ? (text[end] ?? "") : "";
    const safe = !UNSAFE_NEIGHBOR.test(prev) && !UNSAFE_NEIGHBOR.test(next);
    yield { start, end, ch: text.slice(start, end), prev, next, safe };
    i = end;
  }
}

/** Which trim tier an ASCII letter or digit falls in, if any. */
function alnumTier(c: LabelChar, inCode: boolean): 1 | 2 | 3 | undefined {
  if (!ALNUM.test(c.ch)) return undefined;
  const flanked = ALNUM.test(c.prev) && ALNUM.test(c.next);
  if (inCode) return flanked ? 2 : undefined;
  if (!c.safe) return undefined;
  return flanked ? 1 : 3;
}

function pushInteriorAlnum(
  text: string,
  inside: boolean[],
  tier1: TrimRange[],
  tier2: TrimRange[],
  tier3: TrimRange[],
): void {
  const tiers = { 1: tier1, 2: tier2, 3: tier3 };
  for (const c of labelChars(text)) {
    const tier = alnumTier(c, inside[c.start] === true);
    if (tier !== undefined) tiers[tier].push({ start: c.start, end: c.end });
  }
}

function isRedundantHorizSpace(c: LabelChar, length: number): boolean {
  if (c.ch !== " " && c.ch !== "\t") return false;
  return c.prev === " " || c.prev === "\t" || c.start === 0 || c.end === length;
}

function isFallbackPunct(c: LabelChar, length: number): boolean {
  if (!UNTRIMMABLE_PUNCT.test(c.ch) && c.prev !== "\\") return true;
  return isRedundantHorizSpace(c, length);
}

function pushFallbackChars(
  text: string,
  inside: boolean[],
  target: TrimRange[],
  punct: TrimRange[],
): void {
  for (const c of labelChars(text)) {
    const range = { start: c.start, end: c.end };
    if (inside[c.start] === true) {
      if (c.ch !== "`" && !/\s/.test(c.ch)) target.push(range);
    } else if (LETTER.test(c.ch) && c.safe) target.push(range);
    else if (isFallbackPunct(c, text.length)) punct.push(range);
  }
}

/**
 * Choose non-overlapping character ranges inside `[labelStart, labelEnd)` whose
 * removal frees at least `deficit` UTF-8 bytes so a marked label stays within
 * CommonMark's 999-byte limit without altering backticks, brackets, escapes,
 * whitespace, or delimiter neighbors.
 */
export function planLabelTrims(
  content: string,
  labelStart: number,
  labelEnd: number,
  deficit: number,
): TrimRange[] | undefined {
  if (deficit <= 0) return [];
  const text = content.slice(labelStart, labelEnd);
  const inside = inBacktickSpan(text);
  const tier1: TrimRange[] = [];
  const tier2: TrimRange[] = [];
  const tier3: TrimRange[] = [];
  pushInteriorAlnum(text, inside, tier1, tier2, tier3);
  const fallback: TrimRange[] = [];
  const punct: TrimRange[] = [];
  pushFallbackChars(text, inside, fallback, punct);
  const candidates = [...tier1, ...tier2, ...tier3, ...fallback, ...punct];

  const chosen: TrimRange[] = [];
  const used = new Set<number>();
  let freed = 0;
  for (const range of candidates) {
    if (used.has(range.start)) continue;
    used.add(range.start);
    chosen.push({
      start: labelStart + range.start,
      end: labelStart + range.end,
    });
    freed += utf8Bytes(
      content.slice(labelStart + range.start, labelStart + range.end),
    );
    if (freed >= deficit) {
      return chosen.sort((a, b) => a.start - b.start);
    }
  }
  return undefined;
}
