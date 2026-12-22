// Scope: locate and blank every code block and inline code span that Bun's
// CommonMark+GFM parser recognises, preserving line endings and line numbers.
//
// `Bun.markdown.render` reports no source offsets, so after an unmarked render
// confirms the document contains code, unique Private Use Area markers (from
// code points absent from the document) are placed at candidate code-span
// openers, fenced-block info strings, and code-block line ends. Each marked
// render is accepted only when its marker-stripped document outline matches
// the unmarked render; any marker that alters the parse (such as a closing
// fence or an intraword emphasis boundary) is dropped by binary halving.

import {
  keepOutline,
  type MarkerCodec,
  markAlphabet,
  markerCodec,
} from "./markdown-marks.ts";

// A line ending, by CommonMark: LF, CRLF or a lone CR. A CR is lone only when
// no LF follows it, so backtracking can never split one CRLF into two endings.
export const EOL = String.raw`(?:\r\n|\r(?!\n)|\n)`;
const LINE_SPLIT = new RegExp(`(${EOL})`);

/** The CommonMark+GFM options every shared Markdown reader parses with. */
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

const RAW_REF = /\0(\d+)\0/g;
const CONTAINER_PREFIX = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/;
// Blockquote and list-item markers before a fence. Each whitespace run belongs
// to exactly one `[ \t]*` (a list marker only looks ahead at its space), so a
// failing suffix backtracks through one split of the prefix, not exponentially
// many.
const CONTAINERS = String.raw`(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*`;
const FENCE_OPEN_INFO = new RegExp(
  String.raw`^${CONTAINERS}(?:\`{3,}|~{3,})[ \t]*(\S.*)$`,
);
const FENCE_LINE = new RegExp(String.raw`^${CONTAINERS}(\`{3,}|~{3,})(.*)$`);
const LINE_PREFIX_BEFORE_FENCE = new RegExp(`^${CONTAINERS}$`);
// The blockquote markers at a line's start, which blanking keeps so a blanked
// quoted block still separates the prose around it.
const QUOTE_MARKERS = /^(?:[ \t]*>)*/;

interface CodeBlock {
  text: string;
  language: string;
}

interface CodeRender {
  outline: string;
  codes: CodeBlock[];
  spans: string[];
}

interface SourceLine {
  start: number;
  end: number;
  text: string;
}

interface BacktickRun {
  start: number;
  end: number;
}

interface MarkSite {
  at: number;
  kind: "fence-info" | "span" | "code-line";
  index: number;
  fallback: boolean;
}

const SITE_ORDER: Record<MarkSite["kind"], number> = {
  "fence-info": 0,
  span: 1,
  "code-line": 2,
};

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

function renderCodePass(
  markdown: string,
  strip: (text: string) => string,
): CodeRender {
  const codes: CodeBlock[] = [];
  const spans: string[] = [];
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
    text: (children) => `\0${raws.push(children ?? "") - 1}\0`,
  };
  for (const kind of RENDER_KINDS) {
    callbacks[kind] = (children, meta) =>
      `<${kind} ${formatMeta(meta, strip)}>${resolveStripped(children ?? "")}</${kind}>`;
  }
  callbacks.codespan = (children) => {
    const raw = resolveRaw(children ?? "");
    spans.push(raw);
    return `<codespan>${JSON.stringify(strip(raw).trim())}</codespan>`;
  };
  callbacks.code = (children, meta) => {
    const raw = resolveRaw(children ?? "");
    const language = typeof meta?.language === "string" ? meta.language : "";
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
  return { outline, codes, spans };
}

function sourceLinesOf(content: string): SourceLine[] {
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

function matchesCodeLine(text: string, needed: Set<string>): boolean {
  let rest = text;
  for (;;) {
    if (needed.has(rest.trimStart())) return true;
    const stripped = CONTAINER_PREFIX.exec(rest);
    if (!stripped) return false;
    rest = stripped[1] ?? "";
  }
}

function findLineIndex(lines: SourceLine[], offset: number): number {
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((lines[mid]?.start ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function applyMarks(
  content: string,
  sites: MarkSite[],
  ids: number[],
  write: (id: number) => string,
): string {
  const ordered = ids
    .map((id) => ({ id, site: sites[id] as MarkSite }))
    .sort(
      (a, b) =>
        a.site.at - b.site.at ||
        SITE_ORDER[a.site.kind] - SITE_ORDER[b.site.kind] ||
        a.id - b.id,
    );
  let out = "";
  let from = 0;
  for (const { id, site } of ordered) {
    out += content.slice(from, site.at) + write(id);
    from = site.at;
  }
  return out + content.slice(from);
}

function isClosingFenceLine(text: string, openMark: string): boolean {
  const match = FENCE_LINE.exec(text);
  if (!match) return false;
  const [, mark = "", rest = ""] = match;
  return (
    mark[0] === openMark[0] &&
    mark.length >= openMark.length &&
    rest.trim() === ""
  );
}

function mergeRanges(ranges: [number, number][]): [number, number][] {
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

function backtickRuns(content: string): BacktickRun[] {
  const runs: BacktickRun[] = [];
  for (const match of content.matchAll(/`+/g))
    runs.push({ start: match.index, end: match.index + match[0].length });
  return runs;
}

function collectSpanSites(
  content: string,
  lines: SourceLine[],
  runs: BacktickRun[],
): MarkSite[] {
  const sites: MarkSite[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i] as BacktickRun;
    const line = lines[findLineIndex(lines, run.start)] as SourceLine;
    const before = content.slice(line.start, run.start);
    const after = content.slice(run.end, line.end);
    const fenceShaped =
      run.end - run.start >= 3 &&
      LINE_PREFIX_BEFORE_FENCE.test(before) &&
      (after.trim() === "" || !after.includes("`"));
    sites.push({ at: run.end, kind: "span", index: i, fallback: fenceShaped });
  }
  return sites;
}

function neededCodeLines(blocks: CodeBlock[]): Set<string> {
  const needed = new Set<string>();
  for (const block of blocks)
    for (const rawLine of block.text.split("\n"))
      if (rawLine.trim() !== "") needed.add(rawLine.trimStart());
  return needed;
}

function fenceInfoSite(
  line: SourceLine,
  index: number,
  bodyless: boolean,
): MarkSite | undefined {
  const info = FENCE_OPEN_INFO.exec(line.text);
  if (info?.[1] !== undefined)
    return {
      at: line.end - info[1].length,
      kind: "fence-info",
      index,
      fallback: false,
    };
  if (bodyless && FENCE_LINE.exec(line.text)?.[2]?.trim() === "")
    return {
      at: line.end,
      kind: "fence-info",
      index,
      fallback: false,
    };
  return undefined;
}

function collectCodeSites(
  lines: SourceLine[],
  blocks: CodeBlock[],
): MarkSite[] {
  if (blocks.length === 0) return [];
  const needed = neededCodeLines(blocks);
  // A block with no nonblank body line has no code line to mark, so its
  // bare opening fence is marked as an info string instead.
  const bodyless = blocks.some((block) => block.text.trim() === "");
  const sites: MarkSite[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as SourceLine;
    const fenceSite = fenceInfoSite(line, i, bodyless);
    if (fenceSite !== undefined) sites.push(fenceSite);
    if (needed.size > 0 && matchesCodeLine(line.text, needed))
      sites.push({
        at: line.end,
        kind: "code-line",
        index: i,
        fallback: false,
      });
  }
  return sites;
}

function hasUnmarkedSpan(
  plain: CodeRender,
  rendered: CodeRender | undefined,
  sites: MarkSite[],
  codec: MarkerCodec,
): boolean {
  if (plain.spans.length === 0) return false;
  if (rendered === undefined) return true;
  return rendered.spans.some((span) => {
    const id = codec.readStart(span);
    return id === undefined || sites[id]?.kind !== "span";
  });
}

function renderWithMarks(
  content: string,
  plain: CodeRender,
  sites: MarkSite[],
  codec: MarkerCodec,
): CodeRender | undefined {
  const tryIds = (ids: number[]): CodeRender | undefined => {
    const marked = applyMarks(content, sites, ids, codec.write);
    const rendered = renderCodePass(marked, codec.strip);
    return rendered.outline === plain.outline ? rendered : undefined;
  };
  const primaryIds: number[] = [];
  const fallbackIds: number[] = [];
  for (let id = 0; id < sites.length; id++)
    (sites[id]?.fallback ? fallbackIds : primaryIds).push(id);

  let rendered = keepOutline(primaryIds, tryIds);
  if (
    hasUnmarkedSpan(plain, rendered, sites, codec) &&
    fallbackIds.length > 0
  ) {
    const combined = keepOutline([...primaryIds, ...fallbackIds], tryIds);
    if (combined !== undefined) rendered = combined;
  }
  return rendered;
}

function spanRange(
  content: string,
  runs: BacktickRun[],
  siteIndex: number,
): [number, number] | undefined {
  const run = runs[siteIndex];
  if (run === undefined) return undefined;
  let backslashes = 0;
  for (let p = run.start - 1; p >= 0 && content[p] === "\\"; p--) backslashes++;
  const openStart = backslashes % 2 === 1 ? run.start + 1 : run.start;
  const openLen = run.end - openStart;
  for (let j = siteIndex + 1; j < runs.length; j++) {
    const candidate = runs[j] as BacktickRun;
    if (candidate.end - candidate.start === openLen)
      return [openStart, candidate.end];
  }
  return undefined;
}

function collectSpanRanges(
  content: string,
  runs: BacktickRun[],
  sites: MarkSite[],
  codec: MarkerCodec,
  spans: string[],
): [number, number][] {
  const ranges: [number, number][] = [];
  for (const span of spans) {
    const id = codec.readStart(span);
    const site = id === undefined ? undefined : sites[id];
    if (site?.kind !== "span") continue;
    const range = spanRange(content, runs, site.index);
    if (range !== undefined) ranges.push(range);
  }
  return ranges;
}

function lineBlankRange(
  lines: SourceLine[],
  lineIndex: number,
): [number, number] | undefined {
  const line = lines[lineIndex];
  if (line === undefined) return undefined;
  const start = line.start + (QUOTE_MARKERS.exec(line.text)?.[0].length ?? 0);
  return line.end > start ? [start, line.end] : undefined;
}

function bodyLinesOf(text: string): string[] {
  if (text.endsWith("\n")) return text.slice(0, -1).split("\n");
  return text ? text.split("\n") : [];
}

function openFenceLineOf(
  lines: SourceLine[],
  sites: MarkSite[],
  codec: MarkerCodec,
  language: string,
  firstBodyLine: number | undefined,
  closedFenceLines: Set<number>,
): number | undefined {
  const langId = codec.readStart(language);
  const langSite = langId === undefined ? undefined : sites[langId];
  if (langSite?.kind === "fence-info") return langSite.index;
  if (
    firstBodyLine === undefined ||
    firstBodyLine === 0 ||
    closedFenceLines.has(firstBodyLine - 1)
  )
    return undefined;
  const above = lines[firstBodyLine - 1];
  return above && FENCE_LINE.test(above.text) ? firstBodyLine - 1 : undefined;
}

function markBodyLines(
  sites: MarkSite[],
  codec: MarkerCodec,
  bodyLines: string[],
  pushLine: (lineIndex: number) => void,
): number | undefined {
  let firstBodyLine: number | undefined;
  for (let j = 0; j < bodyLines.length; j++) {
    const id = codec.readEnd(bodyLines[j] ?? "");
    const site = id === undefined ? undefined : sites[id];
    if (site?.kind !== "code-line") continue;
    pushLine(site.index);
    if (firstBodyLine === undefined) firstBodyLine = site.index - j;
  }
  return firstBodyLine;
}

function closingFenceLineOf(
  lines: SourceLine[],
  openFenceLine: number,
  bodyLength: number,
): number | undefined {
  const openMark = FENCE_LINE.exec(lines[openFenceLine]?.text ?? "")?.[1];
  const candidate = openFenceLine + 1 + bodyLength;
  if (openMark === undefined || candidate >= lines.length) return undefined;
  return isClosingFenceLine(lines[candidate]?.text ?? "", openMark)
    ? candidate
    : undefined;
}

function collectBlockRanges(
  lines: SourceLine[],
  sites: MarkSite[],
  codec: MarkerCodec,
  blocks: CodeBlock[],
): [number, number][] {
  const ranges: [number, number][] = [];
  const pushLine = (lineIndex: number): void => {
    const range = lineBlankRange(lines, lineIndex);
    if (range !== undefined) ranges.push(range);
  };
  const closedFenceLines = new Set<number>();
  for (const block of blocks) {
    const bodyLines = bodyLinesOf(block.text);
    const firstBodyLine = markBodyLines(sites, codec, bodyLines, pushLine);
    const openFenceLine = openFenceLineOf(
      lines,
      sites,
      codec,
      block.language,
      firstBodyLine,
      closedFenceLines,
    );
    if (openFenceLine === undefined) continue;
    pushLine(openFenceLine);
    const closeLine = closingFenceLineOf(
      lines,
      openFenceLine,
      bodyLines.length,
    );
    if (closeLine !== undefined) {
      pushLine(closeLine);
      closedFenceLines.add(closeLine);
    }
  }
  return ranges;
}

function applyBlanks(content: string, ranges: [number, number][]): string {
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

/**
 * Prose with its code blanked and its line count kept: every fenced code
 * block, indented code block, and inline code span that Bun's CommonMark+GFM
 * parser recognises is replaced with spaces while keeping every line ending,
 * so a finding's line number stays the file's. `prose` drops fenced lines
 * instead.
 */
export function blankCode(content: string): string {
  const plain = renderCodePass(content, (text) => text);
  if (plain.codes.length === 0 && plain.spans.length === 0) return content;

  const lines = sourceLinesOf(content);
  const runs = plain.spans.length > 0 ? backtickRuns(content) : [];
  const sites = [
    ...collectSpanSites(content, lines, runs),
    ...collectCodeSites(lines, plain.codes),
  ];
  if (sites.length === 0) return content;

  const codec = markerCodec(
    markAlphabet(content),
    sites.length,
    "blankCode: the file holds every Private Use Area character, so code offsets cannot be marked",
  );
  const rendered = renderWithMarks(content, plain, sites, codec);
  if (rendered === undefined) return content;

  const ranges = [
    ...collectSpanRanges(content, runs, sites, codec, rendered.spans),
    ...collectBlockRanges(lines, sites, codec, rendered.codes),
  ];
  return applyBlanks(content, ranges);
}
