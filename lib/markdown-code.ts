// Scope: locate and blank every code block and inline code span that Bun's
// CommonMark+GFM parser recognises, preserving line endings and line numbers.
//
// `Bun.markdown.render` reports no source offsets, so after an unmarked render,
// unique Private Use Area markers (from code points absent from the document)
// are placed at candidate code-span openers, fenced-block info strings, and
// code-block line ends. For reference links whose label holds a marker and
// matches a real CommonMark link reference definition (using Bun's parser for
// Unicode case folding), a synthetic top-level definition is prepended to the
// marked render so reference resolution stays intact; a label with no room
// for its markers under the 999-byte limit stays unmarked. Each marked render
// is accepted only when its marker-stripped document outline matches the
// baseline render; any marker that alters the parse (such as a closing fence
// or an intraword emphasis boundary) is dropped by binary halving. A code span
// the accepted render holds without a marker is matched by its text to a
// backtick pair in the source. Code spans inside verified link reference
// definition labels and full reference link labels are also blanked when Bun
// consumes their probe markers without leaking them into rendered output.
//
// Limit: a 999-byte hidden label (definition or full-reference key) made almost
// entirely of backticks, backslashes, or whitespace — leaving fewer than 3
// other UTF-8 bytes to trim for a 3-byte probe marker — cannot be verified by
// the hidden-label probe and stays unblanked.

import {
  applyInsertionsAndTrims,
  type CodeBlock,
  type CodeRender,
  EOL,
  EOL_ALL,
  keepOutline,
  type LabelInsertion,
  type MarkerCodec,
  markAlphabet,
  markerCodec,
  planLabelTrims,
  RENDER_KINDS,
  renderCodePass,
  renderStructure,
  sourceLinesOf,
  type TrimRange,
} from "./markdown-marks.ts";
import {
  addDefinition,
  applyBlanks,
  collectLinkRefs,
  CONTAINERS,
  FENCE_LINE,
  fenceQuoteDepth,
  findLineIndex,
  flattenLabel,
  isClosingFenceLine,
  leadingBackslashes,
  type LinkDef,
  type LinkRefs,
  MARKDOWN_OPTIONS,
  MAX_LABEL_LEN,
  prependDefinitions,
  QUOTE_MARKERS,
  type RefLabel,
  type SourceLine,
  utf8Bytes,
} from "./markdown-refs.ts";

export { EOL, MARKDOWN_OPTIONS, RENDER_KINDS };

const CONTAINER_PREFIX = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/;
const FENCE_OPEN_INFO = new RegExp(
  String.raw`^${CONTAINERS}(?:\`{3,}|~{3,})[ \t]*(\S.*)$`,
);
const LINE_PREFIX_BEFORE_FENCE = new RegExp(`^${CONTAINERS}$`);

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

function matchesCodeLine(text: string, needed: Set<string>): boolean {
  let rest = text;
  for (;;) {
    if (needed.has(rest.trimStart())) return true;
    const stripped = CONTAINER_PREFIX.exec(rest);
    if (!stripped) return false;
    rest = stripped[1] ?? "";
  }
}

interface OrderedSite {
  id: number;
  site: MarkSite;
}

function orderSites(sites: MarkSite[], ids: number[]): OrderedSite[] {
  return ids
    .map((id) => ({ id, site: sites[id] as MarkSite }))
    .sort(
      (a, b) =>
        a.site.at - b.site.at ||
        SITE_ORDER[a.site.kind] - SITE_ORDER[b.site.kind] ||
        a.id - b.id,
    );
}

function advanceCursor(
  ordered: OrderedSite[],
  cursor: number,
  labelStart: number,
): number {
  let next = cursor;
  while (next < ordered.length && (ordered[next]?.site.at ?? 0) <= labelStart)
    next += 1;
  return next;
}

interface MarkedDoc {
  marked: string;
  plainTrimmed?: string;
}

function sliceLabelInsertions(
  ordered: OrderedSite[],
  write: (id: number) => string,
  label: RefLabel,
  from: number,
): LabelInsertion[] {
  const insertions: LabelInsertion[] = [];
  for (let j = from; j < ordered.length; j++) {
    const entry = ordered[j] as OrderedSite;
    if (entry.site.at > label.labelEnd) break;
    insertions.push({ at: entry.site.at, text: write(entry.id) });
  }
  return insertions;
}

function fitLabel(
  content: string,
  labelStart: number,
  labelEnd: number,
  insertions: LabelInsertion[],
): { markedFlat: string; plainFlat: string; trims: TrimRange[] } | undefined {
  const rawMarked = applyInsertionsAndTrims(
    content,
    insertions,
    [],
    labelStart,
    labelEnd,
  );
  const rawFlat = flattenLabel(rawMarked);
  const deficit = Math.max(
    utf8Bytes(rawMarked) - MAX_LABEL_LEN,
    utf8Bytes(rawFlat) - MAX_LABEL_LEN,
  );
  if (deficit <= 0) return { markedFlat: rawFlat, plainFlat: "", trims: [] };
  const trims = planLabelTrims(content, labelStart, labelEnd, deficit);
  if (trims === undefined) return undefined;
  const trimmedMarked = applyInsertionsAndTrims(
    content,
    insertions,
    trims,
    labelStart,
    labelEnd,
  );
  const markedFlat = flattenLabel(trimmedMarked);
  if (
    utf8Bytes(trimmedMarked) > MAX_LABEL_LEN ||
    utf8Bytes(markedFlat) > MAX_LABEL_LEN
  )
    return undefined;
  const plainFlat = flattenLabel(
    applyInsertionsAndTrims(content, [], trims, labelStart, labelEnd),
  );
  return { markedFlat, plainFlat, trims };
}

/**
 * The marked probe rendered, when it renders to the outline it must keep;
 * `readIds` also records which marks reached the output.
 */
function renderProbe(
  doc: MarkedDoc | undefined,
  plain: CodeRender,
  structure: () => string,
  codec: MarkerCodec,
  readIds?: (text: string) => number[],
): CodeRender | undefined {
  if (doc === undefined) return undefined;
  const expectedOutline = expectedOutlineOf(doc, plain, structure, codec);
  if (expectedOutline === undefined) return undefined;
  const rendered = renderCodePass(doc.marked, codec.strip, readIds);
  return rendered.outline === expectedOutline ? rendered : undefined;
}

/**
 * The outline a marked probe must render to: the plain document's, or, when
 * labels were trimmed to fit, the trimmed plain document's, provided the trim
 * kept the document's structure.
 */
function expectedOutlineOf(
  doc: MarkedDoc,
  plain: CodeRender,
  structure: () => string,
  codec: MarkerCodec,
): string | undefined {
  if (doc.plainTrimmed === undefined) return plain.outline;
  if (renderStructure(doc.plainTrimmed) !== structure()) return undefined;
  return renderCodePass(doc.plainTrimmed, codec.strip).outline;
}

/**
 * The document with the markers of `ids`, and a definition for every
 * reference label a marker changed so the reference still resolves. A label
 * whose markers would pass `MAX_LABEL_LEN` keeps its source text, so it still
 * resolves, and `unmarkedSpanRanges` finds its code spans.
 */
function applyMarksWithRefs(
  content: string,
  sites: MarkSite[],
  ids: number[],
  write: (id: number) => string,
  refs: LinkRefs,
): MarkedDoc {
  const ordered = orderSites(sites, ids);
  if (refs.labels.length === 0 || ordered.length === 0) {
    const insertions = ordered.map(({ id, site }) => ({
      at: site.at,
      text: write(id),
    }));
    return { marked: applyInsertionsAndTrims(content, insertions, []) };
  }
  const synthetic: string[] = [];
  const seen = new Set<string>();
  const dropped = new Set<number>();
  let cursor = 0;
  for (const label of refs.labels) {
    cursor = advanceCursor(ordered, cursor, label.labelStart);
    const insertions = sliceLabelInsertions(ordered, write, label, cursor);
    if (insertions.length === 0) continue;
    const marked = applyInsertionsAndTrims(
      content,
      insertions,
      [],
      label.labelStart,
      label.labelEnd,
    );
    const flat = flattenLabel(marked);
    if (
      utf8Bytes(marked) <= MAX_LABEL_LEN &&
      utf8Bytes(flat) <= MAX_LABEL_LEN
    ) {
      addDefinition(seen, synthetic, flat, label.def.rawTail);
      continue;
    }
    for (const ins of insertions) dropped.add(ins.at);
  }
  const insertions = ordered
    .filter(({ site }) => !dropped.has(site.at))
    .map(({ id, site }) => ({ at: site.at, text: write(id) }));
  const marked = prependDefinitions(
    applyInsertionsAndTrims(content, insertions, []),
    synthetic,
  );
  return { marked };
}

/**
 * The text of the code span at `range`, opened by `opener`, as a render shows
 * it trimmed: line endings read as spaces.
 */
function spanContent(
  content: string,
  range: [number, number],
  opener: BacktickRun,
): string {
  const openLen = opener.end - range[0];
  return content
    .slice(range[0] + openLen, range[1] - openLen)
    .replace(EOL_ALL, " ")
    .trim();
}

/**
 * The code spans the marked render holds without a marker (in a label too
 * long for markers, or past the bounded number of renders), each matched by
 * its text to a backtick pair no other range covers, so a pair Bun did not
 * read as code stays in the scanned text. A run whose marker reached the
 * render opens no unmarked span (an opener would have carried it), so its
 * pair, such as one in raw HTML, is never taken. Span site `i` is run `i`.
 */
function unmarkedSpanRanges(
  content: string,
  runs: BacktickRun[],
  rendered: CodeRender,
  sites: MarkSite[],
  codec: MarkerCodec,
  taken: [number, number][],
): [number, number][] {
  const left = unmarkedSpanTexts(rendered, sites, codec);
  const ranges: [number, number][] = [];
  for (let i = 0; i < runs.length && left.size > 0; i++) {
    if (rendered.seenIds.has(i)) continue;
    const range = freeSpanRange(content, runs, i, [...taken, ...ranges]);
    if (range === undefined) continue;
    const text = spanContent(content, range, runs[i] as BacktickRun);
    if (takeOne(left, text)) ranges.push(range);
  }
  return ranges;
}

/** How often each text stands in a code span the render holds without a marker. */
function unmarkedSpanTexts(
  rendered: CodeRender,
  sites: MarkSite[],
  codec: MarkerCodec,
): Map<string, number> {
  const texts = new Map<string, number>();
  for (const span of rendered.spans) {
    if (openerSite(span, sites, codec)?.kind === "span") continue;
    const text = codec.strip(span).trim();
    texts.set(text, (texts.get(text) ?? 0) + 1);
  }
  return texts;
}

/** Take one `key` from the counts, if one is left. */
function takeOne(counts: Map<string, number>, key: string): boolean {
  const count = counts.get(key);
  if (count === undefined) return false;
  if (count > 1) counts.set(key, count - 1);
  else counts.delete(key);
  return true;
}

/** The span the run at `index` opens, unless it overlaps a range in `taken`. */
function freeSpanRange(
  content: string,
  runs: BacktickRun[],
  index: number,
  taken: [number, number][],
): [number, number] | undefined {
  const range = spanRange(content, runs, index);
  if (range === undefined) return undefined;
  const [a, b] = range;
  return taken.some(([start, end]) => a < end && b > start) ? undefined : range;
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
      fallback: true,
    };
  return undefined;
}

function collectCodeSites(
  lines: SourceLine[],
  blocks: CodeBlock[],
): MarkSite[] {
  if (blocks.length === 0) return [];
  const needed = neededCodeLines(blocks);
  // A bare block with no nonblank body line has neither an info string nor a
  // code line to mark, so bare fences are tried as fallback info-string sites.
  const bodyless = blocks.some(
    (block) => block.text.trim() === "" && block.language.trim() === "",
  );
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

/**
 * The span site a rendered code span's opener marker names. A fence-shaped
 * opener that is no fence (its info holds a backtick, or it is indented past
 * a fence) also carries a fence-info marker at the same offset, before it.
 */
function openerSite(
  span: string,
  sites: MarkSite[],
  codec: MarkerCodec,
): MarkSite | undefined {
  const firstId = codec.readStart(span);
  const first = firstId === undefined ? undefined : sites[firstId];
  if (first?.kind !== "fence-info" || firstId === undefined) return first;
  const nextId = codec.readStart(span.slice(codec.write(firstId).length));
  const next = nextId === undefined ? undefined : sites[nextId];
  return next?.kind === "span" && next.at === first.at ? next : first;
}

function hasUnmarkedSpan(
  plain: CodeRender,
  rendered: CodeRender | undefined,
  sites: MarkSite[],
  codec: MarkerCodec,
): boolean {
  if (plain.spans.length === 0) return false;
  if (rendered === undefined) return true;
  return rendered.spans.some(
    (span) => openerSite(span, sites, codec)?.kind !== "span",
  );
}

function insideAny(at: number, ranges: [number, number][]): boolean {
  return ranges.some(([start, end]) => at > start && at <= end);
}

/**
 * The marked render that keeps the most sites. A marker in a definition's
 * label, or in the label of a full reference, stops the two matching, and
 * neither label renders, so those sites and fence-shaped span candidates are
 * tried only when a span is still unmarked,
 * beside the sites already kept: tried first they would spend the bounded
 * number of renders on markers that cannot stay.
 */
function blockStatus(
  lines: SourceLine[],
  sites: MarkSite[],
  codec: MarkerCodec,
  plain: CodeRender,
  rendered: CodeRender | undefined,
): { hasUnmarked: boolean; claimed: Set<number> } {
  const claimed = new Set<number>();
  if (plain.codes.length === 0) return { hasUnmarked: false, claimed };
  if (rendered === undefined) return { hasUnmarked: true, claimed };
  let hasUnmarked = false;
  const closedFenceLines = new Set<number>();
  for (const block of rendered.codes) {
    const bodyLines = bodyLinesOf(block.text);
    const firstBodyLine = markBodyLines(sites, codec, bodyLines);
    const openFenceLine = openFenceLineOf(
      lines,
      sites,
      codec,
      block.language,
      firstBodyLine,
      closedFenceLines,
    );
    if (openFenceLine === undefined && firstBodyLine === undefined) {
      hasUnmarked = true;
      continue;
    }
    if (openFenceLine === undefined) continue;
    claimed.add(openFenceLine);
    for (let j = 0; j < bodyLines.length; j++)
      claimed.add(openFenceLine + 1 + j);
    const closeLine = closingFenceLineOf(
      lines,
      openFenceLine,
      bodyLines.length,
    );
    if (closeLine !== undefined) {
      claimed.add(closeLine);
      closedFenceLines.add(closeLine);
    }
  }
  return { hasUnmarked, claimed };
}

function splitSiteIds(
  sites: MarkSite[],
  unrendered: [number, number][],
): { primaryIds: number[]; spanLaterIds: number[]; bareFenceIds: number[] } {
  const primaryIds: number[] = [];
  const spanLaterIds: number[] = [];
  const bareFenceIds: number[] = [];
  for (let id = 0; id < sites.length; id++) {
    const site = sites[id] as MarkSite;
    if (site.kind === "fence-info" && site.fallback) bareFenceIds.push(id);
    else if (site.fallback || insideAny(site.at, unrendered))
      spanLaterIds.push(id);
    else primaryIds.push(id);
  }
  return { primaryIds, spanLaterIds, bareFenceIds };
}

function stepBareFenceParity(
  text: string,
  open: { mark: string; depth: number } | undefined,
): { closed: boolean; next: { mark: string; depth: number } | undefined } {
  const depth = fenceQuoteDepth(text);
  const active = open !== undefined && depth >= open.depth ? open : undefined;
  if (
    active !== undefined &&
    isClosingFenceLine(text, active.mark, active.depth)
  )
    return { closed: true, next: undefined };
  if (active !== undefined) return { closed: false, next: active };
  const mark = FENCE_LINE.exec(text)?.[1];
  return {
    closed: false,
    next: mark === undefined ? undefined : { mark, depth },
  };
}

function partitionBareFenceIds(
  lines: SourceLine[],
  sites: MarkSite[],
  bareIds: number[],
  claimed: Set<number>,
): { openers: number[]; closers: number[] } {
  const openers: number[] = [];
  const closers: number[] = [];
  let open: { mark: string; depth: number } | undefined;
  for (const id of bareIds) {
    const lineIndex = (sites[id] as MarkSite).index;
    if (claimed.has(lineIndex)) continue;
    const step = stepBareFenceParity(lines[lineIndex]?.text ?? "", open);
    open = step.next;
    (step.closed ? closers : openers).push(id);
  }
  return { openers, closers };
}

function tryBareFences(
  ctx: {
    lines: SourceLine[];
    sites: MarkSite[];
    codec: MarkerCodec;
    plain: CodeRender;
  },
  bareFenceIds: number[],
  getBest: () => CodeRender | undefined,
  extend: (ids: number[]) => void,
): void {
  if (bareFenceIds.length === 0) return;
  const { lines, sites, codec, plain } = ctx;
  const status = blockStatus(lines, sites, codec, plain, getBest());
  if (!status.hasUnmarked) return;
  const { openers, closers } = partitionBareFenceIds(
    lines,
    sites,
    bareFenceIds,
    status.claimed,
  );
  if (openers.length > 0) extend(openers);
  if (
    closers.length > 0 &&
    blockStatus(lines, sites, codec, plain, getBest()).hasUnmarked
  )
    extend(closers);
}

function renderWithMarks(
  content: string,
  plain: CodeRender,
  lines: SourceLine[],
  sites: MarkSite[],
  codec: MarkerCodec,
  refs: LinkRefs,
  confirmed: [number, number][],
): CodeRender | undefined {
  let baseStructure: string | undefined;
  const structure = (): string => {
    baseStructure ??= renderStructure(content);
    return baseStructure;
  };
  let best: CodeRender | undefined;
  let kept: number[] = [];
  const tryIds = (ids: number[]): CodeRender | undefined => {
    const doc = applyMarksWithRefs(content, sites, ids, codec.write, refs);
    const rendered = renderProbe(doc, plain, structure, codec, codec.readIds);
    if (rendered === undefined) return undefined;
    best = rendered;
    kept = ids;
    return rendered;
  };
  const extend = (ids: number[]): void => {
    const base = kept;
    keepOutline(ids, (more) => tryIds([...base, ...more]));
  };
  const { primaryIds, spanLaterIds, bareFenceIds } = splitSiteIds(sites, [
    ...refs.defLabels,
    ...confirmed,
  ]);
  keepOutline(primaryIds, tryIds);
  if (spanLaterIds.length > 0 && hasUnmarkedSpan(plain, best, sites, codec))
    extend(spanLaterIds);
  tryBareFences(
    { lines, sites, codec, plain },
    bareFenceIds,
    () => best,
    extend,
  );
  return best;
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
    const site = openerSite(span, sites, codec);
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
  const above = lines[firstBodyLine - 1]?.text ?? "";
  return opensFence(above, codec.strip(language))
    ? firstBodyLine - 1
    : undefined;
}

/**
 * Whether `text` can be the opening fence of a block in `language`: a fence's
 * language is its info string's first word, so a fence-shaped line whose first
 * word differs (prose above an indented block) opens none.
 */
function opensFence(text: string, language: string): boolean {
  const fence = FENCE_LINE.exec(text);
  return (
    fence !== null && (fence[2] ?? "").trim().split(/[ \t]/)[0] === language
  );
}

function markBodyLines(
  sites: MarkSite[],
  codec: MarkerCodec,
  bodyLines: string[],
  pushLine?: (lineIndex: number) => void,
): number | undefined {
  let firstBodyLine: number | undefined;
  for (let j = 0; j < bodyLines.length; j++) {
    const id = codec.readEnd(bodyLines[j] ?? "");
    const site = id === undefined ? undefined : sites[id];
    if (site?.kind !== "code-line") continue;
    pushLine?.(site.index);
    if (firstBodyLine === undefined) firstBodyLine = site.index - j;
  }
  return firstBodyLine;
}

function closingFenceLineOf(
  lines: SourceLine[],
  openFenceLine: number,
  bodyLength: number,
): number | undefined {
  const openText = lines[openFenceLine]?.text ?? "";
  const openMark = FENCE_LINE.exec(openText)?.[1];
  const candidate = openFenceLine + 1 + bodyLength;
  if (openMark === undefined || candidate >= lines.length) return undefined;
  return isClosingFenceLine(
    lines[candidate]?.text ?? "",
    openMark,
    fenceQuoteDepth(openText),
  )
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
    for (let j = 0; j < bodyLines.length; j++) pushLine(openFenceLine + 1 + j);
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

interface HiddenCandidate {
  kind: "def" | "full-ref";
  labelStart: number;
  labelEnd: number;
  def: LinkDef;
}

function buildHiddenProbe(
  content: string,
  candidates: HiddenCandidate[],
  ids: number[],
  write: (id: number) => string,
  refs: LinkRefs,
): MarkedDoc | undefined {
  const insertions: LabelInsertion[] = [];
  const trims: TrimRange[] = [];
  const syntheticMarked: string[] = [];
  const syntheticPlain: string[] = [];
  const seenMarked = new Set<string>();
  const seenPlain = new Set<string>();

  for (const def of refs.defList) {
    const flat = flattenLabel(content.slice(def.labelStart, def.labelEnd));
    if (utf8Bytes(flat) > MAX_LABEL_LEN) continue;
    addDefinition(seenMarked, syntheticMarked, flat, def.rawTail);
  }
  const fullRefTrims: TrimRange[] = [];
  for (const id of ids) {
    const cand = candidates[id] as HiddenCandidate;
    const ins: LabelInsertion = { at: cand.labelStart, text: write(id) };
    insertions.push(ins);
    const fitted = fitLabel(content, cand.labelStart, cand.labelEnd, [ins]);
    if (fitted === undefined) return undefined;
    trims.push(...fitted.trims);
    if (cand.kind !== "full-ref") continue;
    const tail = cand.def.rawTail;
    addDefinition(seenMarked, syntheticMarked, fitted.markedFlat, tail);
    if (fitted.trims.length === 0) continue;
    fullRefTrims.push(...fitted.trims);
    addDefinition(seenPlain, syntheticPlain, fitted.plainFlat, tail);
  }
  const marked = prependDefinitions(
    applyInsertionsAndTrims(content, insertions, trims),
    syntheticMarked,
  );
  if (fullRefTrims.length === 0) return { marked };
  const plainTrimmed = prependDefinitions(
    applyInsertionsAndTrims(content, [], fullRefTrims),
    syntheticPlain,
  );
  return { marked, plainTrimmed };
}

function verifyHiddenLabels(
  content: string,
  plain: CodeRender,
  refs: LinkRefs,
): [number, number][] {
  const candidates: HiddenCandidate[] = [
    ...refs.fullRefLabels.map((label) => ({
      kind: "full-ref" as const,
      labelStart: label.labelStart,
      labelEnd: label.labelEnd,
      def: label.def,
    })),
    ...refs.defLabels.map(([labelStart, labelEnd], i) => ({
      kind: "def" as const,
      labelStart,
      labelEnd,
      def: refs.defList[i] as LinkDef,
    })),
  ];
  if (candidates.length === 0) return [];

  const codec = markerCodec(
    markAlphabet(content),
    candidates.length,
    "blankCode: the file holds every Private Use Area character, so code offsets cannot be marked",
  );
  let baseStructure: string | undefined;
  const structure = (): string => {
    baseStructure ??= renderStructure(content);
    return baseStructure;
  };
  const allIds = candidates.map((_, i) => i);
  let acceptedIds: number[] = [];
  const accepted = keepOutline(allIds, (ids) => {
    const doc = buildHiddenProbe(content, candidates, ids, codec.write, refs);
    const rendered = renderProbe(doc, plain, structure, codec, codec.readIds);
    if (rendered === undefined) return undefined;
    acceptedIds = ids;
    return rendered;
  });
  if (accepted === undefined) return [];
  const confirmed: [number, number][] = [];
  for (const id of acceptedIds) {
    if (accepted.seenIds.has(id)) continue;
    const cand = candidates[id] as HiddenCandidate;
    confirmed.push([cand.labelStart, cand.labelEnd]);
  }
  return confirmed;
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
  const hasVisibleCode = plain.codes.length > 0 || plain.spans.length > 0;
  if (!hasVisibleCode && !content.includes("`")) return content;

  const lines = sourceLinesOf(content);
  const refs = collectLinkRefs(content, lines);
  if (!hasVisibleCode && refs.defLabels.length === 0) return content;

  const confirmed =
    refs.defLabels.length > 0 ? verifyHiddenLabels(content, plain, refs) : [];
  const ranges: [number, number][] = collectDefSpanRanges(content, confirmed);
  if (hasVisibleCode) {
    const runs = plain.spans.length > 0 ? backtickRuns(content) : [];
    const sites = [
      ...collectSpanSites(content, lines, runs),
      ...collectCodeSites(lines, plain.codes),
    ];
    if (sites.length > 0) {
      const codec = markerCodec(
        markAlphabet(content),
        sites.length,
        "blankCode: the file holds every Private Use Area character, so code offsets cannot be marked",
      );
      const rendered = renderWithMarks(
        content,
        plain,
        lines,
        sites,
        codec,
        refs,
        confirmed,
      );
      if (rendered !== undefined) {
        ranges.push(
          ...collectSpanRanges(content, runs, sites, codec, rendered.spans),
          ...collectBlockRanges(lines, sites, codec, rendered.codes),
        );
        ranges.push(
          ...unmarkedSpanRanges(content, runs, rendered, sites, codec, [
            ...ranges,
            ...confirmed,
          ]),
        );
      }
    }
  }
  return applyBlanks(content, ranges);
}
