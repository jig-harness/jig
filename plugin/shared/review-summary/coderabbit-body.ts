/**
 * CodeRabbit's pull-request review body, read into the findings it carries in
 * no thread: its "Outside diff range comments", "Nitpick comments",
 * "Duplicate comments" and "Follow-up" sections. Read off its real reviews.
 */
/** The body sections that carry findings. */
export type ReviewBodySection =
  | "outside-diff"
  | "nitpick"
  | "duplicate"
  | "follow-up";

/** One finding in a review body. */
export interface ReviewBodyEntry {
  section: ReviewBodySection;
  path: string;
  /** The lines it names: `31-35`, or `34`. */
  lines: string;
  text: string;
  /** The id the reviewer marks it with, where its format has one. */
  id?: string;
}

export interface ParsedReviewBody {
  entries: ReviewBodyEntry[];
  /** Per section, the entry count its heading declares. */
  declared: Partial<Record<ReviewBodySection, number>>;
  /** Every entry id the body carries outside fenced code; none in a format without them. */
  ids: string[];
}

const SECTION_WORDS: Readonly<Record<string, ReviewBodySection>> = {
  "outside diff range comments": "outside-diff",
  "nitpick comments": "nitpick",
  "duplicate comments": "duplicate",
  "follow-up": "follow-up",
};

/**
 * A section heading: a `<summary>` or a bold line naming the section and its
 * count, `⚠️ Outside diff range comments (2)`, `Nitpick comments: 1` or
 * `Follow-up (1)`.
 */
const HEADING =
  /^(?:<summary>|\*\*).*?(?<![\w./-])(outside diff range comments|nitpick comments|duplicate comments|follow-up)\s*(?:\((\d+)\)|:\s*(\d+))/i;

/** The id CodeRabbit marks each entry with, on a line of its own. */
const ENTRY_ID = /^<!--\s*cr-comment:v\d+:([0-9a-f]+)\s*-->$/;

/** A file's group in a section: `<summary>src/a.ts (2)</summary>` or `src/a.ts: 2`. */
const GROUP = /^<summary>([^<>]+?)(?:\s*\(\d+\)|:\s*\d+)<\/summary>/;

/**
 * An entry in a file's group, opening with its lines: `` `31-35`: … ``, or in
 * earlier reviews `` Line range hint `31-35`: … ``.
 */
const RANGE_ENTRY = /^(?:Line range hint )?`(\d+(?:-\d+)?)`:\s*(.*)$/;

/** An entry that names its own file, on a line of its own: `` `src/a.ts:34` ``. */
const LOCATED_ENTRY = /^`([^`\s]+?):(\d+(?:-\d+)?)`$/;

/** Layout lines that are no part of an entry's text. */
const SCAFFOLD =
  /^(?:<\/?(?:dl|dd|blockquote|br)\s*\/?>|<\/blockquote><\/details>|<!--[\s\S]*-->|---)$/;

/** A code fence: three or more backticks or tildes. */
const FENCE = /^(`{3,}|~{3,})(.*)$/;

/** The ASCII punctuation a backslash escapes. */
const ESCAPABLE = /^[!-/:-@[-`{-~]$/;

/** A blockquote's markers, which a callout puts before every line. */
const QUOTE = /^\s*(?:>[ \t]?)+/;

interface Section {
  kind: ReviewBodySection;
  /** The `<details>` depth of its heading. */
  depth: number;
  /** A bold heading in a callout, which ends with the callout. */
  byQuote: boolean;
}

interface Open {
  section: ReviewBodySection;
  path: string;
  lines: string;
  depth: number;
  text: string[];
  id?: string;
}

interface ParseState extends ParsedReviewBody {
  /** How many `<details>` blocks enclose the line. */
  depth: number;
  /** The fence the open code block opened with, as CommonMark closes it. */
  fence: string | null;
  /** The length of the backtick run of a code span still open, else 0. */
  span: number;
  /** The body's lines and the index of the one being read. */
  lines: string[];
  index: number;
  section: Section | null;
  group: { path: string; depth: number } | null;
  entry: Open | null;
}

function closeEntry(st: ParseState): void {
  if (st.entry === null) return;
  const { section, path, lines, text, id } = st.entry;
  const entry = { section, path, lines, text: text.join("\n").trim() };
  st.entries.push(id === undefined ? entry : { ...entry, id });
  st.entry = null;
}

function endSection(st: ParseState): void {
  closeEntry(st);
  st.section = null;
  st.group = null;
}

/**
 * Whether `trimmed` can open a code block: a fence whose backtick info string
 * holds no backtick, since a line that does is inline code.
 */
function opensFence(trimmed: string): boolean {
  const m = trimmed.match(FENCE);
  return m !== null && !(m[1]?.[0] === "`" && m[2]?.includes("`"));
}

/**
 * A line of fenced code, kept in the entry it belongs to; false for any other.
 * A block closes on a fence of its opener's character, at least as long, with
 * nothing after it, so a shorter fence inside it is code.
 */
function fenced(st: ParseState, line: string, trimmed: string): boolean {
  if (st.fence === null && !opensFence(trimmed)) return false;
  st.fence = fenceAfter(st.fence, trimmed.match(FENCE));
  if (st.entry?.depth === st.depth) st.entry.text.push(line);
  return true;
}

/** The fence still open after a line, given the one open before it. */
function fenceAfter(
  open: string | null,
  m: RegExpMatchArray | null,
): string | null {
  if (open === null) return m?.[1] ?? null;
  return m && closesFence(open, m[1] ?? "", m[2] ?? "") ? null : open;
}

/** A backslash pair as markup sees it: nothing for a backtick, `_` for other escaped punctuation. */
function escaped(pair: string): string {
  if (pair[1] === "`") return "";
  return ESCAPABLE.test(pair[1] ?? "") ? "_" : pair;
}

/**
 * `text` without its inline code spans, as CommonMark reads them: a span opens
 * on a backtick run and closes on the next run of the same length, across
 * lines until a blank line ends the paragraph (`st.span` carries the open
 * run's length).
 */
function withoutCode(st: ParseState, text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "`") {
      i = takeRun(st, text, i);
    } else if (st.span === 0 && c === "\\" && i + 1 < text.length) {
      // A backslash escape: the next character is literal, a backtick
      // included. Escaped punctuation is masked so no tag or marker reads it.
      out += escaped(text.slice(i, i + 2));
      i += 2;
    } else {
      if (st.span === 0) out += c;
      i++;
    }
  }
  return out;
}

/** Reads the backtick run at `i`, opening or closing a span; returns its end. */
function takeRun(st: ParseState, text: string, i: number): number {
  let j = i;
  while (text[j] === "`") j++;
  // An opener with no closer in its paragraph is literal text.
  if (st.span === 0) {
    if (hasCloser(st, text, j, j - i)) st.span = j - i;
  } else if (st.span === j - i) st.span = 0;
  return j;
}

/** Whether a backtick run of `size` follows `from` in `text` or its paragraph. */
function hasCloser(
  st: ParseState,
  text: string,
  from: number,
  size: number,
): boolean {
  if (hasRun(text, from, size)) return true;
  for (let k = st.index + 1; k < st.lines.length; k++) {
    const next = (st.lines[k] ?? "").replace(QUOTE, "").trim();
    if (next === "" || opensFence(next)) return false;
    if (hasRun(next, 0, size)) return true;
  }
  return false;
}

function hasRun(text: string, from: number, size: number): boolean {
  let i = from;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (text[j] === "`") j++;
    if (j - i === size) return true;
    i = j;
  }
  return false;
}

function closesFence(open: string, fence: string, rest: string): boolean {
  return fence[0] === open[0] && fence.length >= open.length && !rest.trim();
}

/** Opens the section `trimmed` heads; false when it heads none. */
function opensSection(
  st: ParseState,
  trimmed: string,
  byQuote: boolean,
): boolean {
  const m = trimmed.match(HEADING);
  const kind = SECTION_WORDS[(m?.[1] ?? "").toLowerCase()];
  if (m === null || kind === undefined) return false;
  endSection(st);
  st.section = { kind, depth: st.depth, byQuote };
  st.declared[kind] = (st.declared[kind] ?? 0) + Number(m[2] ?? m[3]);
  return true;
}

/**
 * The entry `trimmed` opens: in a file's group, by its lines; outside one,
 * by its own file and lines.
 */
function entryAt(
  st: ParseState,
  trimmed: string,
): Pick<Open, "path" | "lines" | "text"> | null {
  if (st.group !== null) {
    if (st.depth !== st.group.depth) return null;
    const m = trimmed.match(RANGE_ENTRY);
    return m && { path: st.group.path, lines: m[1] ?? "", text: [m[2] ?? ""] };
  }
  const m = trimmed.match(LOCATED_ENTRY);
  return m && { path: m[1] ?? "", lines: m[2] ?? "", text: [] };
}

/** Opens the file group or entry `trimmed` starts; false when it starts neither. */
function opensBlock(
  st: ParseState,
  section: Section,
  trimmed: string,
): boolean {
  const group = st.depth > section.depth ? trimmed.match(GROUP) : null;
  if (group) {
    closeEntry(st);
    st.group = { path: (group[1] ?? "").trim(), depth: st.depth };
    return true;
  }
  const at = entryAt(st, trimmed);
  if (at === null) return false;
  closeEntry(st);
  st.entry = { section: section.kind, ...at, depth: st.depth };
  return true;
}

/** Ends the entry, group and section the line's closing tags left. */
function leaveClosed(st: ParseState): void {
  if (st.entry !== null && st.depth < st.entry.depth) closeEntry(st);
  if (st.group !== null && st.depth < st.group.depth) st.group = null;
  const section = st.section;
  if (section !== null && !section.byQuote && st.depth < section.depth)
    endSection(st);
}

/**
 * Adds a line of the open entry's own block to its text, unless it is layout;
 * the entry's id line names its id.
 */
function appendText(
  st: ParseState,
  line: string,
  trimmed: string,
  id: string | undefined,
): void {
  const entry = st.entry;
  if (entry?.depth !== st.depth) return;
  if (id !== undefined) entry.id ??= id;
  else if (!SCAFFOLD.test(trimmed)) entry.text.push(line);
}

/** Opens the section or block a line heads; false for a line that heads none. */
function opensStructure(
  st: ParseState,
  line: { markup: string; trimmed: string; quoted: boolean },
  continuesSpan: boolean,
): boolean {
  if (opensSection(st, line.markup.trim(), line.quoted)) return true;
  return (
    !continuesSpan &&
    st.section !== null &&
    opensBlock(st, st.section, line.trimmed)
  );
}

function count(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

/** The entry id `markup` is the line of, recorded in the body's ids. */
function noteId(st: ParseState, markup: string): string | undefined {
  const id = markup.trim().match(ENTRY_ID)?.[1];
  if (id !== undefined && !st.ids.includes(id)) st.ids.push(id);
  return id;
}

function step(st: ParseState, raw: string): void {
  const quoted = QUOTE.test(raw);
  const line = raw.replace(QUOTE, "").trimEnd();
  const trimmed = line.trim();
  if (st.section?.byQuote && !quoted) endSection(st);
  if (fenced(st, line, trimmed)) return;
  if (trimmed === "") st.span = 0;
  // Code spans are prose: neither their tags nor their markers are layout.
  // A line that continues a span is prose throughout, so it opens no block;
  // one that starts outside any span may open entries by their backticked
  // locations, which only the raw text shows.
  const continuesSpan = st.span !== 0;
  const markup = withoutCode(st, trimmed);
  const id = noteId(st, markup);
  const opens = count(markup, /<details\b/g);
  st.depth += opens;
  const structural = opensStructure(
    st,
    { markup, trimmed, quoted: quoted && opens === 0 },
    continuesSpan,
  );
  if (!structural && opens === 0) appendText(st, line, trimmed, id);
  st.depth -= count(markup, /<\/details>/g);
  leaveClosed(st);
}

/**
 * CodeRabbit's review body. Each section is a `<details>` block (or, for
 * outside-diff comments, a bold heading inside a `> [!CAUTION]` callout)
 * holding either one `<details>` block per file, whose entries open with
 * their lines, or one `<details>` block per finding, which names its file and
 * lines on a line of its own. Nested blocks (the prompt for AI agents, a
 * suggested fix) and fenced code outside an entry are skipped.
 */
export function parseCodeRabbitBody(body: string): ParsedReviewBody {
  const st: ParseState = {
    entries: [],
    declared: {},
    ids: [],
    depth: 0,
    fence: null,
    span: 0,
    lines: body.split(/\r?\n/),
    index: 0,
    section: null,
    group: null,
    entry: null,
  };
  for (st.index = 0; st.index < st.lines.length; st.index++)
    step(st, st.lines[st.index] ?? "");
  closeEntry(st);
  return { entries: st.entries, declared: st.declared, ids: st.ids };
}
