// Scope: locate and blank every code block and inline code span that Bun's
// CommonMark+GFM parser recognises, preserving line endings and line numbers.
//
// `Bun.markdown.render` reports no source offsets, so after an unmarked render
// confirms the document contains code, unique Private Use Area markers (from
// code points absent from the document) are placed at candidate code-span
// openers, fenced-block info strings, and code-block line ends. For reference
// links whose label holds a marker and matches a real CommonMark link
// reference definition, a synthetic top-level definition is prepended to the
// marked render so reference resolution stays intact. Each marked render is
// accepted only when its marker-stripped document outline matches the unmarked
// render; any marker that alters the parse (such as a closing fence or an
// intraword emphasis boundary) is dropped by binary halving. Code spans inside
// real link reference definition labels are also blanked so shortcut and
// collapsed references never leak their matching definitions as prose drift.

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
const DEF_PREFIX = new RegExp(`^(${CONTAINERS} {0,3})\\[`);
const ATX_OR_RULE =
  /^[ \t]*(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;
const LABEL_LINE_BREAK = /\r?\n|\r/g;
const STRIP_LINE_CONTAINERS = new RegExp(`^${CONTAINERS}`);
const MAX_LABEL_LEN = 999;

interface LinkDef {
  rawTail: string;
  labelStart: number;
  labelEnd: number;
}

interface RefLabel {
  labelStart: number;
  labelEnd: number;
  key: string;
}

interface LinkRefs {
  defs: Map<string, LinkDef>;
  defLabels: [number, number][];
  labels: RefLabel[];
}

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

function leadingBackslashes(content: string, index: number): number {
  let count = 0;
  for (let p = index - 1; p >= 0 && content[p] === "\\"; p--) count++;
  return count;
}

function isEscaped(content: string, index: number): boolean {
  return leadingBackslashes(content, index) % 2 === 1;
}

function flattenLabel(label: string): string {
  return label
    .replace(LABEL_LINE_BREAK, "\n")
    .split("\n")
    .map((line, i) => (i === 0 ? line : line.replace(/^[ \t]*>[ \t]?/, "")))
    .join(" ")
    .replace(/[ \t\r\n]+/g, " ")
    .trim();
}

function normalizeLabel(label: string): string {
  return flattenLabel(label).toLowerCase();
}

function isBlankRest(text: string): boolean {
  return text.replace(STRIP_LINE_CONTAINERS, "").trim() === "";
}

function scanLinkLabel(
  content: string,
  lines: SourceLine[],
  openBracket: number,
): number | undefined {
  let hasNonSpace = false;
  let lineIndex = findLineIndex(lines, openBracket);
  let i = openBracket + 1;
  while (i < content.length) {
    if (i - (openBracket + 1) > MAX_LABEL_LEN) return undefined;
    const ch = content[i] as string;
    if (ch === "\\") {
      hasNonSpace = true;
      i += 2;
      continue;
    }
    if (ch === "[") return undefined;
    if (ch === "]") return hasNonSpace ? i : undefined;
    if (ch === "\r" || ch === "\n") {
      i += ch === "\r" && content[i + 1] === "\n" ? 2 : 1;
      lineIndex += 1;
      const nextLine = lines[lineIndex];
      if (nextLine === undefined || isBlankRest(nextLine.text))
        return undefined;
      continue;
    }
    if (ch !== " " && ch !== "\t") hasNonSpace = true;
    i += 1;
  }
  return undefined;
}

function skipHorizSpace(text: string, from: number): number {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i += 1;
  return i;
}

function parseDestination(text: string, from: number): number | undefined {
  if (from >= text.length) return undefined;
  if (text[from] === "<") {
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
  let parens = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i] as string;
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) break;
    if (ch === "\\") {
      i += i + 1 < text.length ? 2 : 1;
      continue;
    }
    if (ch === "(") parens += 1;
    else if (ch === ")") {
      if (parens === 0) break;
      parens -= 1;
    }
    i += 1;
  }
  return i > from && parens === 0 ? i : undefined;
}

function parseTitle(
  lines: SourceLine[],
  startLine: number,
  fromInLine: number,
): { endLine: number; text: string } | undefined {
  const firstLine = lines[startLine]?.text ?? "";
  const opener = firstLine[fromInLine];
  if (opener !== '"' && opener !== "'" && opener !== "(") return undefined;
  const closer = opener === "(" ? ")" : opener;
  let text = opener;
  let lineIdx = startLine;
  let pos = fromInLine + 1;
  for (;;) {
    const line = lines[lineIdx]?.text ?? "";
    while (pos < line.length) {
      const ch = line[pos] as string;
      if (ch === "\\") {
        text += line.slice(pos, pos + 2);
        pos += 2;
        continue;
      }
      text += ch;
      pos += 1;
      if (ch === closer) {
        return line.slice(pos).trim() === ""
          ? { endLine: lineIdx, text }
          : undefined;
      }
    }
    lineIdx += 1;
    const next = lines[lineIdx];
    if (next === undefined || isBlankRest(next.text)) return undefined;
    text += "\n";
    pos = QUOTE_MARKERS.exec(next.text)?.[0].length ?? 0;
    pos = skipHorizSpace(next.text, pos);
  }
}

function parseLinkDefAt(
  content: string,
  lines: SourceLine[],
  startLine: number,
): { def: LinkDef; endLine: number; key: string } | undefined {
  const line = lines[startLine] as SourceLine;
  const prefix = DEF_PREFIX.exec(line.text);
  if (prefix?.[1] === undefined) return undefined;
  const openBracket = line.start + prefix[1].length;
  const closeBracket = scanLinkLabel(content, lines, openBracket);
  if (closeBracket === undefined || content[closeBracket + 1] !== ":")
    return undefined;
  const labelStart = openBracket + 1;
  const labelEnd = closeBracket;
  let curLine = findLineIndex(lines, closeBracket + 1);
  let pos = closeBracket + 2 - (lines[curLine]?.start ?? 0);
  let curText = lines[curLine]?.text ?? "";
  pos = skipHorizSpace(curText, pos);
  if (pos >= curText.length) {
    curLine += 1;
    const next = lines[curLine];
    if (next === undefined || isBlankRest(next.text)) return undefined;
    curText = next.text;
    pos = skipHorizSpace(
      curText,
      STRIP_LINE_CONTAINERS.exec(curText)?.[0].length ?? 0,
    );
  }
  const destEnd = parseDestination(curText, pos);
  if (destEnd === undefined) return undefined;
  const dest = curText.slice(pos, destEnd);
  const afterDest = skipHorizSpace(curText, destEnd);
  const sameLineTail = curText.slice(afterDest);
  let rawTail = dest;
  let endLine = curLine;
  if (sameLineTail !== "") {
    if (afterDest === destEnd) return undefined;
    const title = parseTitle(lines, curLine, afterDest);
    if (title === undefined) return undefined;
    rawTail = `${dest} ${title.text}`;
    endLine = title.endLine;
  } else if (curLine + 1 < lines.length) {
    const next = lines[curLine + 1] as SourceLine;
    if (!isBlankRest(next.text)) {
      const nextPos = skipHorizSpace(
        next.text,
        STRIP_LINE_CONTAINERS.exec(next.text)?.[0].length ?? 0,
      );
      const title = parseTitle(lines, curLine + 1, nextPos);
      if (title !== undefined) {
        rawTail = `${dest} ${title.text}`;
        endLine = title.endLine;
      }
    }
  }
  const key = normalizeLabel(content.slice(labelStart, labelEnd));
  return { def: { rawTail, labelStart, labelEnd }, endLine, key };
}

function collectLinkRefs(content: string, lines: SourceLine[]): LinkRefs {
  const defs = new Map<string, LinkDef>();
  const defLabels: [number, number][] = [];
  const fencedRanges: [number, number][] = [];
  const defRanges: [number, number][] = [];
  let openFence: { mark: string; start: number } | undefined;
  let canStartDef = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as SourceLine;
    if (openFence !== undefined) {
      if (isClosingFenceLine(line.text, openFence.mark)) {
        fencedRanges.push([openFence.start, line.end]);
        openFence = undefined;
        canStartDef = true;
      }
      continue;
    }
    const fence = FENCE_LINE.exec(line.text);
    if (fence?.[1] !== undefined) {
      const info = fence[2] ?? "";
      if (!(fence[1][0] === "`" && info.includes("`"))) {
        openFence = { mark: fence[1], start: line.start };
        continue;
      }
    }
    if (
      isBlankRest(line.text) ||
      ATX_OR_RULE.test(line.text.replace(STRIP_LINE_CONTAINERS, ""))
    ) {
      canStartDef = true;
      continue;
    }
    if (canStartDef) {
      const parsed = parseLinkDefAt(content, lines, i);
      if (parsed !== undefined) {
        const label = content.slice(parsed.def.labelStart, parsed.def.labelEnd);
        defRanges.push([
          parsed.def.labelStart,
          (lines[parsed.endLine] as SourceLine).end,
        ]);
        if (label.includes("`")) {
          if (!defs.has(parsed.key)) defs.set(parsed.key, parsed.def);
          defLabels.push([parsed.def.labelStart, parsed.def.labelEnd]);
        }
        i = parsed.endLine;
        canStartDef = true;
        continue;
      }
    }
    canStartDef = false;
  }
  if (openFence !== undefined)
    fencedRanges.push([openFence.start, content.length]);
  if (defs.size === 0) return { defs, defLabels, labels: [] };

  const skip = mergeRanges([...fencedRanges, ...defRanges]);
  let skipIdx = 0;
  const labels: RefLabel[] = [];
  for (let i = 0; i < content.length; i++) {
    while (skipIdx < skip.length && (skip[skipIdx] as [number, number])[1] <= i)
      skipIdx += 1;
    const range = skip[skipIdx];
    if (range !== undefined && i >= range[0] && i < range[1]) {
      i = range[1] - 1;
      continue;
    }
    if (content[i] !== "[" || isEscaped(content, i)) continue;
    const close = scanLinkLabel(content, lines, i);
    if (close === undefined) continue;
    const labelStart = i + 1;
    const key = normalizeLabel(content.slice(labelStart, close));
    if (!defs.has(key)) continue;
    const after = content[close + 1];
    // Inline links (`[text](url)`) and full link text (`[text][ref]`) do not
    // resolve the bracketed content as a reference key; collapsed (`[]`) and
    // shortcut links do.
    if (after === "(") continue;
    if (after === "[" && content[close + 2] !== "]") {
      i = close;
      continue;
    }
    labels.push({ labelStart, labelEnd: close, key });
    i = close;
  }
  return { defs, defLabels, labels };
}

function applyMarksWithRefs(
  content: string,
  sites: MarkSite[],
  ids: number[],
  write: (id: number) => string,
  refs: LinkRefs,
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
  out += content.slice(from);
  if (refs.labels.length === 0 || ordered.length === 0) return out;

  const synthetic: string[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  for (const label of refs.labels) {
    while (
      cursor < ordered.length &&
      (ordered[cursor]?.site.at ?? 0) <= label.labelStart
    )
      cursor += 1;
    let markedLabel = "";
    let pos = label.labelStart;
    let touched = false;
    for (let j = cursor; j < ordered.length; j++) {
      const entry = ordered[j] as { id: number; site: MarkSite };
      if (entry.site.at > label.labelEnd) break;
      touched = true;
      markedLabel += content.slice(pos, entry.site.at) + write(entry.id);
      pos = entry.site.at;
    }
    if (!touched) continue;
    markedLabel += content.slice(pos, label.labelEnd);
    const def = refs.defs.get(label.key);
    if (def === undefined) continue;
    const flatLabel = flattenLabel(markedLabel);
    if (flatLabel === "" || seen.has(flatLabel)) continue;
    seen.add(flatLabel);
    synthetic.push(`[${flatLabel}]: ${def.rawTail}`);
  }
  if (synthetic.length === 0) return out;
  const bom = out.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? out.slice(1) : out;
  return `${bom}${synthetic.join("\n")}\n\n${body}`;
}

function collectDefSpanRanges(
  content: string,
  defLabels: [number, number][],
): [number, number][] {
  const ranges: [number, number][] = [];
  for (const [labelStart, labelEnd] of defLabels) {
    const slice = content.slice(labelStart, labelEnd);
    const runs = backtickRuns(slice);
    for (let i = 0; i < runs.length; i++) {
      const range = spanRange(slice, runs, i);
      if (range === undefined) continue;
      ranges.push([labelStart + range[0], labelStart + range[1]]);
      const closeEnd = range[1];
      while (i + 1 < runs.length && (runs[i + 1]?.end ?? 0) <= closeEnd) i += 1;
    }
  }
  return ranges;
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
  refs: LinkRefs,
): CodeRender | undefined {
  const tryIds = (ids: number[]): CodeRender | undefined => {
    const marked = applyMarksWithRefs(content, sites, ids, codec.write, refs);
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
  const openStart =
    leadingBackslashes(content, run.start) % 2 === 1
      ? run.start + 1
      : run.start;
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
  const refs = collectLinkRefs(content, lines);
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
  const rendered = renderWithMarks(content, plain, sites, codec, refs);
  if (rendered === undefined) return content;

  const ranges = [
    ...collectSpanRanges(content, runs, sites, codec, rendered.spans),
    ...collectBlockRanges(lines, sites, codec, rendered.codes),
    ...collectDefSpanRanges(content, refs.defLabels),
  ];
  return applyBlanks(content, ranges);
}
