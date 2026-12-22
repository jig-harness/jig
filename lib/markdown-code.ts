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

/** A Markdown file whose code cannot be marked because it holds every PUA character. */
class UnmarkableMarkdownError extends Error {}

const ALPHABET_SIZE = 256;
const MARKED_RENDERS = 64;
const PUA_CHARS = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;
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
const LINE_PREFIX_BEFORE_FENCE = new RegExp(String.raw`^${CONTAINERS}$`);
// The blockquote markers at a line's start, which blanking keeps so a blanked
// quoted block still separates the prose around it.
const QUOTE_MARKERS = /^(?:[ \t]*>)*/;

interface CodeRender {
  outline: string;
  codes: { text: string; language: string }[];
  spans: string[];
}

interface SourceLine {
  start: number;
  end: number;
  text: string;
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

function markAlphabet(content: string): string[] {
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

function markerCodec(digits: string[], count: number) {
  if (digits.length === 0 || (digits.length === 1 && count > 1))
    throw new UnmarkableMarkdownError(
      "blankCode: the file holds every Private Use Area character, so code offsets cannot be marked",
    );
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
  const strip = (text: string): string =>
    [...text].filter((ch) => !values.has(ch)).join("");
  return { write, readStart, readEnd, strip };
}

function renderCodePass(
  markdown: string,
  strip: (text: string) => string,
): CodeRender {
  const codes: { text: string; language: string }[] = [];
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
    callbacks[kind] = (children, meta) => {
      const inner = children ?? "";
      if (kind === "codespan") {
        const raw = resolveRaw(inner);
        spans.push(raw);
        return `<codespan>${JSON.stringify(strip(raw).trim())}</codespan>`;
      }
      if (kind === "code") {
        const raw = resolveRaw(inner);
        const language =
          typeof meta?.language === "string" ? meta.language : "";
        codes.push({ text: raw, language });
        return `<code ${JSON.stringify(strip(language))}>${JSON.stringify(strip(raw))}</code>`;
      }
      const kept: [string, unknown][] = [];
      for (const [name, value] of Object.entries(meta ?? {})) {
        const shown = typeof value === "string" ? strip(value) : value;
        if (shown !== undefined && shown !== "") kept.push([name, shown]);
      }
      return `<${kind} ${JSON.stringify(kept)}>${resolveStripped(inner)}</${kind}>`;
    };
  }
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

function keepOutline<T>(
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
  const runs: { start: number; end: number }[] = [];
  if (plain.spans.length > 0) {
    for (const match of content.matchAll(/`+/g))
      runs.push({ start: match.index, end: match.index + match[0].length });
  }

  const sites: MarkSite[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i] as { start: number; end: number };
    const line = lines[findLineIndex(lines, run.start)] as SourceLine;
    const before = content.slice(line.start, run.start);
    const after = content.slice(run.end, line.end);
    const fenceShaped =
      run.end - run.start >= 3 &&
      LINE_PREFIX_BEFORE_FENCE.test(before) &&
      (after.trim() === "" || !after.includes("`"));
    sites.push({ at: run.end, kind: "span", index: i, fallback: fenceShaped });
  }

  if (plain.codes.length > 0) {
    const needed = new Set<string>();
    for (const block of plain.codes)
      for (const rawLine of block.text.split("\n"))
        if (rawLine.trim() !== "") needed.add(rawLine.trimStart());
    // A block with no nonblank body line has no code line to mark, so its
    // bare opening fence is marked as an info string instead.
    const bodyless = plain.codes.some((block) => block.text.trim() === "");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as SourceLine;
      const info = FENCE_OPEN_INFO.exec(line.text);
      if (info?.[1] !== undefined)
        sites.push({
          at: line.end - info[1].length,
          kind: "fence-info",
          index: i,
          fallback: false,
        });
      else if (bodyless && FENCE_LINE.exec(line.text)?.[2]?.trim() === "")
        sites.push({
          at: line.end,
          kind: "fence-info",
          index: i,
          fallback: false,
        });
      if (needed.size > 0 && matchesCodeLine(line.text, needed))
        sites.push({
          at: line.end,
          kind: "code-line",
          index: i,
          fallback: false,
        });
    }
  }

  if (sites.length === 0) return content;
  const digits = markAlphabet(content);
  const codec = markerCodec(digits, sites.length);
  const tryIds = (ids: number[]): CodeRender | undefined => {
    const marked = applyMarks(content, sites, ids, codec.write);
    const rendered = renderCodePass(marked, codec.strip);
    return rendered.outline === plain.outline ? rendered : undefined;
  };

  const primaryIds = sites
    .map((site, id) => ({ site, id }))
    .filter(({ site }) => !site.fallback)
    .map(({ id }) => id);
  const fallbackIds = sites
    .map((site, id) => ({ site, id }))
    .filter(({ site }) => site.fallback)
    .map(({ id }) => id);

  let rendered = keepOutline(primaryIds, tryIds);
  const missingSpan =
    plain.spans.length > 0 &&
    (rendered === undefined ||
      rendered.spans.some((span) => {
        const id = codec.readStart(span);
        return id === undefined || sites[id]?.kind !== "span";
      }));
  if (missingSpan && fallbackIds.length > 0) {
    const combined = keepOutline([...primaryIds, ...fallbackIds], tryIds);
    if (combined !== undefined) rendered = combined;
  }
  if (rendered === undefined) return content;

  const ranges: [number, number][] = [];
  for (const span of rendered.spans) {
    const id = codec.readStart(span);
    const site = id === undefined ? undefined : sites[id];
    if (site?.kind !== "span") continue;
    const run = runs[site.index];
    if (run === undefined) continue;
    let backslashes = 0;
    for (let p = run.start - 1; p >= 0 && content[p] === "\\"; p--)
      backslashes++;
    const openStart = backslashes % 2 === 1 ? run.start + 1 : run.start;
    const openLen = run.end - openStart;
    let closeEnd: number | undefined;
    for (let j = site.index + 1; j < runs.length; j++) {
      const candidate = runs[j] as { start: number; end: number };
      if (candidate.end - candidate.start === openLen) {
        closeEnd = candidate.end;
        break;
      }
    }
    if (closeEnd !== undefined) ranges.push([openStart, closeEnd]);
  }

  const blankLine = (lineIndex: number): void => {
    const line = lines[lineIndex];
    if (line === undefined) return;
    const start = line.start + (QUOTE_MARKERS.exec(line.text)?.[0].length ?? 0);
    if (line.end > start) ranges.push([start, line.end]);
  };

  const closedFenceLines = new Set<number>();
  for (const block of rendered.codes) {
    const bodyLines = block.text.endsWith("\n")
      ? block.text.slice(0, -1).split("\n")
      : block.text
        ? block.text.split("\n")
        : [];
    let firstBodyLine: number | undefined;
    for (let j = 0; j < bodyLines.length; j++) {
      const id = codec.readEnd(bodyLines[j] ?? "");
      const site = id === undefined ? undefined : sites[id];
      if (site?.kind === "code-line") {
        blankLine(site.index);
        if (firstBodyLine === undefined) firstBodyLine = site.index - j;
      }
    }
    const langId = codec.readStart(block.language);
    const langSite = langId === undefined ? undefined : sites[langId];
    let openFenceLine: number | undefined;
    if (langSite?.kind === "fence-info") {
      openFenceLine = langSite.index;
      if (firstBodyLine === undefined) firstBodyLine = openFenceLine + 1;
    } else if (
      firstBodyLine !== undefined &&
      firstBodyLine > 0 &&
      !closedFenceLines.has(firstBodyLine - 1)
    ) {
      const above = lines[firstBodyLine - 1];
      if (above && FENCE_LINE.test(above.text))
        openFenceLine = firstBodyLine - 1;
    }
    if (openFenceLine !== undefined) {
      blankLine(openFenceLine);
      const openMatch = FENCE_LINE.exec(lines[openFenceLine]?.text ?? "");
      const openMark = openMatch?.[1];
      const closeCandidate = openFenceLine + 1 + bodyLines.length;
      if (
        openMark !== undefined &&
        closeCandidate < lines.length &&
        isClosingFenceLine(lines[closeCandidate]?.text ?? "", openMark)
      ) {
        blankLine(closeCandidate);
        closedFenceLines.add(closeCandidate);
      }
    }
  }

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
