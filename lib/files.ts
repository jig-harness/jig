import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { unescapeDestination } from "./markdown-links.ts";

const repoFilesCache = new AsyncLocalStorage<Map<string, string[]>>();

/**
 * Memoize `repoFiles()` snapshots across all checks invoked within `run`.
 * Outside this scope `repoFiles()` always reads live state from disk.
 */
export function withRepoFilesCache<T>(run: () => T): T {
  const existing = repoFilesCache.getStore();
  if (existing !== undefined) return run();
  return repoFilesCache.run(new Map<string, string[]>(), run);
}

/**
 * List files relative to a root; exclusions apply to relative components.
 * Regular files and links to them by default; with `everyEntry`, every entry
 * that is not a directory, so a caller that checks an entry's kind before
 * reading it also sees links to nothing, FIFOs and devices.
 */
export function walk(
  root: string,
  exclude: string[] = [".git", "node_modules"],
  everyEntry = false,
): string[] {
  const files: string[] = [];
  function visit(relative: string): void {
    for (const entry of readdirSync(join(root, relative), {
      withFileTypes: true,
    })) {
      if (exclude.includes(entry.name)) continue;
      const name = join(relative, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (
        everyEntry ||
        entry.isFile() ||
        (entry.isSymbolicLink() && statSync(join(root, name)).isFile())
      )
        files.push(name);
    }
  }
  visit("");
  return files.sort();
}

/**
 * A file's text, read only once its path is shown to reach a regular file.
 * A FIFO blocks the read and a device such as /dev/zero never ends it, so
 * every other kind of entry, a link to nothing included, throws instead.
 */
export function readRegularFile(path: string): string {
  const target = statSync(path, { throwIfNoEntry: false });
  if (!target) throw new Error("a link to nothing");
  if (!target.isFile()) throw new Error("not a regular file");
  return readFileSync(path, "utf8");
}

/**
 * Git supplies repository scope; NUL records preserve spaces and Unicode.
 * Git still lists a tracked file deleted from the working tree until the
 * deletion is staged, so only entries present on disk (a link to nothing
 * included) are returned. Outside a git work tree the walk stands in,
 * `everyEntry` as for `walk`. Names use forward slashes on every platform.
 */
function computeRepoFiles(root: string, everyEntry: boolean): string[] {
  if (!statSync(root).isDirectory())
    throw new Error(`root is not a directory: ${root}`);
  const absRoot = resolve(root);
  const listed = Bun.spawnSync([
    "git",
    "-C",
    absRoot,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  if (listed.exitCode !== 0) {
    const probe = Bun.spawnSync([
      "git",
      "-C",
      absRoot,
      "rev-parse",
      "--is-inside-work-tree",
    ]);
    if (probe.exitCode !== 0)
      return walk(root, [".git", "node_modules"], everyEntry).map((name) =>
        name.replaceAll("\\", "/"),
      );
    throw new Error(`git ls-files failed under ${root}`);
  }
  return [
    ...new Set(listed.stdout.toString().split("\0").filter(Boolean)),
  ].filter((name) => lstatSync(join(root, name), { throwIfNoEntry: false }));
}

export function repoFiles(root: string, { everyEntry = false } = {}): string[] {
  const cache = repoFilesCache.getStore();
  if (cache === undefined) return computeRepoFiles(root, everyEntry);
  const key = `${resolve(root)}\0${everyEntry ? "1" : "0"}`;
  const cached = cache.get(key);
  if (cached !== undefined) return [...cached];
  const computed = computeRepoFiles(root, everyEntry);
  cache.set(key, computed);
  return [...computed];
}

export function markdownFiles(root: string, excluded: string[]): string[] {
  return repoFiles(root)
    .filter(
      (name) =>
        name.endsWith(".md") &&
        !name.split(/[\\/]/).some((part) => excluded.includes(part)) &&
        existsSync(join(root, name)),
    )
    .map((name) => join(root, name));
}

/** Mask fenced blocks using the same toggle convention as the legacy gates. */
export function prose(content: string): string {
  let fenced = false;
  return content
    .split("\n")
    .filter((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return false;
      }
      return !fenced;
    })
    .join("\n")
    .replace(/`[^`]*`/g, "");
}

// A fence line, by CommonMark's grammar: up to three spaces, then three or more
// backticks or tildes. A backtick fence's info string holds no backtick, so
// ```example``` is an inline code span, not a fence.
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/;

/** The fence open after `line`, given the one open before it: a fence closes
 * only on a line of its own character, at least as long, with nothing after.
 * A line's own carriage return is its ending, not its text. */
export function fenceAfter(
  open: string | undefined,
  line: string,
): string | undefined {
  const [, marks = "", rest = ""] = FENCE.exec(line.replace(/\r$/, "")) ?? [];
  if (open === undefined) return marks || undefined;
  const closes =
    marks[0] === open[0] && marks.length >= open.length && rest.trim() === "";
  return closes ? undefined : open;
}

// A line ending, by CommonMark: LF, CRLF or a lone CR. A CR is lone only when
// no LF follows it, so backtracking can never split one CRLF into two endings.
export const EOL = String.raw`(?:\r\n|\r(?!\n)|\n)`;
const LINE_END = new RegExp(`(${EOL})`);

// A line that is a block of its own whatever is open before it: blank, an ATX
// heading, a thematic break or setext underline.
const OWN_BLOCK =
  /^[ \t]*$|^ {0,3}(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|=+[ \t]*$)/;
// A setext underline of dashes too short for a thematic break; it underlines
// only a paragraph, and elsewhere is a list item.
const SETEXT_DASHES = /^ {0,3}-+[ \t]*$/;
// A list item's marker and the text after it.
const LIST_ITEM = /^[ \t]*(?:[-+*]|(\d{1,9})[.)])(?:[ \t]+(.*)|$)/;
// A table's delimiter row, which makes the line above it a header row.
const DELIMITER_ROW =
  /^[ \t]*(?=[^|]*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
// One block-quote marker.
const QUOTE_MARKER = /^ {0,3}>[ \t]?/;

/** A line's block-quote depth and its content inside the quotes. */
function quoted(line: string): { depth: number; content: string } {
  let depth = 0;
  let content = line;
  for (let m = QUOTE_MARKER.exec(content); m; m = QUOTE_MARKER.exec(content)) {
    depth++;
    content = content.slice(m[0].length);
  }
  return { depth, content };
}

/** What is open before a line: a paragraph whose last matched container is
 * the paragraph itself, one inside a list item, or a table, at a quote depth. */
interface Open {
  kind: "none" | "paragraph" | "list" | "table";
  depth: number;
}

/** Whether a list item on this line may end the paragraph open before it.
 * By CommonMark, a paragraph is interrupted only by a non-empty item that is a
 * bullet or an ordered item starting at 1; outside a paragraph any item opens. */
function listInterrupts(open: Open, depth: number, item: RegExpExecArray) {
  if (open.kind !== "paragraph" || depth !== open.depth) return true;
  const [, start, rest = ""] = item;
  return rest.trim() !== "" && (start === undefined || Number(start) === 1);
}

/** How one line meets the block open before it: whether it ends that block,
 * whether it is a block of its own, and what is open after it. Tables follow
 * GitHub's extension: a header row is the line above a delimiter row, and
 * every line after it is a row until a blank line or another block. */
function blockStep(
  open: Open,
  line: string,
  next: string | undefined,
): { ends: boolean; own: boolean; open: Open } {
  const { depth, content } = quoted(line);
  const none: Open = { kind: "none", depth };
  if (
    OWN_BLOCK.test(content) ||
    (open.kind === "paragraph" &&
      depth === open.depth &&
      SETEXT_DASHES.test(content))
  )
    return { ends: true, own: true, open: none };
  const table: Open = { kind: "table", depth };
  if (open.kind === "table" && depth === open.depth)
    return { ends: true, own: true, open: table };
  const below = next === undefined ? undefined : quoted(next);
  if (
    content.includes("|") &&
    below?.depth === depth &&
    DELIMITER_ROW.test(below.content)
  )
    return { ends: true, own: true, open: table };
  const item = LIST_ITEM.exec(content);
  const list: Open = { kind: "list", depth };
  if (item && listInterrupts(open, depth, item))
    return { ends: true, own: false, open: list };
  if (depth > open.depth || open.kind === "none")
    return {
      ends: true,
      own: false,
      open: item ? list : { kind: "paragraph", depth },
    };
  return { ends: false, own: false, open };
}

/** The length of the backtick run starting at `at`. */
function runAt(text: string, at: number): number {
  let end = at;
  while (text[end] === "`") end++;
  return end - at;
}

/** Where the backtick run closing an `length`-long opener starts, scanning
 * from `from`, or -1 when the end comes first. Inside a span a backslash is
 * literal, so it escapes nothing. */
function closingRun(text: string, from: number, length: number): number {
  for (let at = from; at < text.length; ) {
    if (text[at] !== "`") {
      at++;
      continue;
    }
    const run = runAt(text, at);
    if (run === length) return at;
    at += run;
  }
  return -1;
}

/** The code spans of one block by CommonMark's grammar, as spaces with their
 * line endings kept: a backtick run opens one unless a backslash escapes its
 * first backtick, and a run of the same length in the block closes it. */
function blankSpans(text: string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    if (char === "\\") {
      out += text.slice(at, at + 2);
      at += 2;
      continue;
    }
    if (char !== "`") {
      out += char;
      at++;
      continue;
    }
    const run = runAt(text, at);
    const close = closingRun(text, at + run, run);
    const end = close === -1 ? at + run : close + run;
    const taken = text.slice(at, end);
    out += close === -1 ? taken : taken.replace(/[^\r\n]/g, " ");
    at = end;
  }
  return out;
}

/**
 * Prose with its code blanked and its line count kept: the lines of a fenced
 * block (by `fenceAfter`'s grammar) become empty and a code span, one that
 * crosses lines included, becomes spaces with its line endings kept, so a
 * finding's line number is the file's. A code span is found within one block,
 * as CommonMark parses inline content, and a line ends the block before it
 * only where CommonMark lets it interrupt what is open (`blockStep`): an
 * ordered item not starting at 1 continues a paragraph, a line starting with a
 * pipe is a table row only under a header and delimiter row. Indented code and
 * fences inside a block quote are not recognised. `prose` drops the lines
 * instead.
 */
export function blankCode(content: string): string {
  let fence: string | undefined;
  // Odd indexes hold the line endings, kept as they are.
  const parts = content.split(LINE_END);
  for (let i = 0; i < parts.length; i += 2) {
    const before = fence;
    fence = fenceAfter(before, parts[i] as string);
    if (before !== undefined || fence !== undefined) parts[i] = "";
  }
  let out = "";
  let block = "";
  let open: Open = { kind: "none", depth: 0 };
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] as string;
    const step = blockStep(open, line, parts[i + 2]);
    if (step.ends) {
      out += blankSpans(block);
      block = "";
    }
    block += line + (parts[i + 1] ?? "");
    if (step.own) {
      out += blankSpans(block);
      block = "";
    }
    open = step.open;
  }
  return out + blankSpans(block);
}

/** One inline element inside a non-code block, with comments removed and link targets resolved. */
export type MarkdownInline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: MarkdownInline[] }
  | { kind: "image"; src: string; children: MarkdownInline[] };

/** One block of Markdown as the gate reads it: its text on one line and where it starts. */
export interface MarkdownBlock {
  text: string;
  line: number;
  /** Whether the block is code, whose text readers see literally. */
  code: boolean;
  /** Parsed inline structure for non-code blocks. */
  inlines?: MarkdownInline[];
}

interface ParsedBlock {
  text: string;
  code: boolean;
  inlines?: MarkdownInline[];
}

interface MdNode {
  kind: string;
  meta: Record<string, unknown> | undefined;
  children: MdNode[];
  text: string;
}

const EOL_SPLIT = new RegExp(EOL);
const HTML_COMMENT = /<!--(?:>|->|[\s\S]*?(?:-->|$))/g;
const INLINE_COMMENT = /^<!--(?:>|->|[\s\S]*-->)$/;
const REF_SPLIT = /(\0\d+\0)/;
const REF_TOKEN = /^\0(\d+)\0$/;
const DEF_LINE = /^ {0,3}\[[^\]]+\]:/;
const MARKDOWN_OPTIONS: Bun.markdown.Options = {
  tables: true,
  strikethrough: true,
  tasklists: false,
};
const BLOCK_KINDS = new Set([
  "paragraph",
  "heading",
  "code",
  "html",
  "tr",
  "list",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "hr",
]);
const RENDER_KINDS = [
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

const normalizeText = (text: string): string =>
  text.replace(/\s+/g, " ").trim();

const textNode = (text: string): MdNode => ({
  kind: "text",
  meta: undefined,
  children: [],
  text,
});

function parseMarkdownNodes(markdown: string): MdNode[] {
  const nodes: MdNode[] = [];
  const ref = (node: MdNode): string => `\0${nodes.push(node) - 1}\0`;
  const childrenOf = (rendered: string | undefined): MdNode[] => {
    if (!rendered) return [];
    const out: MdNode[] = [];
    for (const part of rendered.split(REF_SPLIT)) {
      if (!part) continue;
      const match = REF_TOKEN.exec(part);
      out.push(match ? (nodes[Number(match[1])] as MdNode) : textNode(part));
    }
    return out;
  };
  const callbacks: Record<
    string,
    (children: string | undefined, meta?: Record<string, unknown>) => string
  > = {
    text: (text) => ref(textNode(text ?? "")),
  };
  for (const kind of RENDER_KINDS)
    callbacks[kind] = (children, meta) =>
      ref({ kind, meta, children: childrenOf(children), text: "" });
  return childrenOf(
    Bun.markdown.render(
      markdown,
      callbacks as Parameters<typeof Bun.markdown.render>[1],
      MARKDOWN_OPTIONS,
    ),
  );
}

function rawNodeText(nodes: MdNode[]): string {
  return nodes.map((n) => n.text + rawNodeText(n.children)).join("");
}

function collectLink(node: MdNode): MarkdownInline {
  const inner: MarkdownInline[] = [];
  collectInlines(node.children, inner);
  const href =
    typeof node.meta?.href === "string"
      ? unescapeDestination(node.meta.href)
      : "";
  return { kind: "link", href, children: inner };
}

function collectImage(node: MdNode): MarkdownInline {
  const inner: MarkdownInline[] = [];
  collectInlines(node.children, inner);
  const src =
    typeof node.meta?.src === "string"
      ? unescapeDestination(node.meta.src)
      : "";
  return { kind: "image", src, children: inner };
}

/** Link and image destinations referenced inside `inlines`, in document order. */
export function inlineTargets(inlines: MarkdownInline[]): string[] {
  return inlines.flatMap((item) => {
    if (item.kind === "link")
      return [item.href, ...inlineTargets(item.children)];
    if (item.kind === "image")
      return [item.src, ...inlineTargets(item.children)];
    return [];
  });
}

function collectInlines(nodes: MdNode[], out: MarkdownInline[]): void {
  for (const node of nodes) collectInlineNode(node, out);
}

function collectInlineNode(node: MdNode, out: MarkdownInline[]): void {
  if (node.kind === "text") {
    if (!INLINE_COMMENT.test(node.text))
      out.push({ kind: "text", text: node.text });
    return;
  }
  if (node.kind === "codespan") {
    out.push({ kind: "code", text: rawNodeText(node.children) });
    return;
  }
  if (node.kind === "link") {
    out.push(collectLink(node));
    return;
  }
  if (node.kind === "image") {
    out.push(collectImage(node));
    return;
  }
  if (node.kind === "th" || node.kind === "td") {
    out.push({ kind: "text", text: " " });
    collectInlines(node.children, out);
    out.push({ kind: "text", text: " " });
    return;
  }
  collectInlines(node.children, out);
}

function inlinesToText(inlines: MarkdownInline[]): string {
  return inlines
    .map((item) => {
      if (item.kind === "text") return item.text;
      if (item.kind === "code") return `\`${item.text}\``;
      return inlinesToText(item.children);
    })
    .join("");
}

function pushInlineBlock(nodes: MdNode[], out: ParsedBlock[]): void {
  const inlines: MarkdownInline[] = [];
  collectInlines(nodes, inlines);
  const text = normalizeText(inlinesToText(inlines));
  if (text || inlineTargets(inlines).some(Boolean))
    out.push({ code: false, text, inlines });
}

function collectListItem(node: MdNode, out: ParsedBlock[]): void {
  let pending: MdNode[] = [];
  const flush = (): void => {
    if (pending.length) {
      pushInlineBlock(pending, out);
      pending = [];
    }
  };
  for (const child of node.children) {
    if (BLOCK_KINDS.has(child.kind)) {
      flush();
      collectBlocks([child], out);
    } else {
      pending.push(child);
    }
  }
  flush();
}

const INLINE_BLOCK_KINDS = new Set(["paragraph", "heading", "tr"]);

function collectBlocks(nodes: MdNode[], out: ParsedBlock[]): void {
  for (const node of nodes) collectBlockNode(node, out);
}

function collectBlockNode(node: MdNode, out: ParsedBlock[]): void {
  if (node.kind === "hr") return;
  if (node.kind === "code") {
    const text = normalizeText(rawNodeText(node.children));
    if (text) out.push({ code: true, text });
    return;
  }
  if (node.kind === "html") {
    const text = normalizeText(
      rawNodeText(node.children).replace(HTML_COMMENT, " "),
    );
    if (text)
      out.push({ code: false, text, inlines: [{ kind: "text", text }] });
    return;
  }
  if (INLINE_BLOCK_KINDS.has(node.kind)) {
    pushInlineBlock(node.children, out);
    return;
  }
  if (node.kind === "listItem") {
    collectListItem(node, out);
    return;
  }
  collectBlocks(node.children, out);
}

function parseBlocks(markdown: string): ParsedBlock[] {
  const out: ParsedBlock[] = [];
  collectBlocks(parseMarkdownNodes(markdown), out);
  return out;
}

const blockKey = (block: ParsedBlock): string => {
  const targets = block.inlines ? inlineTargets(block.inlines).join("\0") : "";
  return `${block.code ? "c" : "p"}:${block.text}\0${targets}`;
};

function frontmatterLineCount(lines: string[]): number {
  if (lines[0] !== "---") return 0;
  const end = lines.indexOf("---", 1);
  return end > 0 ? end + 1 : 0;
}

function trimBlankRange(
  lines: string[],
  from: number,
  to: number,
): [number, number] {
  let start = from;
  let end = to;
  while (start < end && (lines[start] ?? "").trim() === "") start++;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end--;
  return [start, end];
}

function candidateSplits(
  lines: string[],
  from: number,
  to: number,
  blanksOnly: boolean,
  limit: number,
): number[] {
  const middle = (from + to) / 2;
  const out: number[] = [];
  for (let at = from + 1; at < to - (blanksOnly ? 1 : 0); at++) {
    const isBlank = (lines[at] ?? "").trim() === "";
    if (!blanksOnly || isBlank) out.push(at);
  }
  return out
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))
    .slice(0, limit);
}

function locateBlockLines(lines: string[], whole: ParsedBlock[]): number[] {
  let fence: string | undefined;
  const definitions = lines
    .filter((line) => {
      const before = fence;
      fence = fenceAfter(before, line);
      if (before !== undefined || fence !== undefined) return false;
      return (
        DEF_LINE.test(line) &&
        Bun.markdown.html(line, MARKDOWN_OPTIONS).trim() === ""
      );
    })
    .join("\n");
  const slice = (a: number, b: number): string => {
    const body = lines.slice(a, b).join("\n");
    return definitions ? `${body}\n\n${definitions}` : body;
  };
  const html = (a: number, b: number): string =>
    Bun.markdown.html(slice(a, b), MARKDOWN_OPTIONS);
  const keys = (a: number, b: number): string[] =>
    parseBlocks(slice(a, b)).map(blockKey);

  const sameKeys = (a: string[], b: string[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);

  const trySplit = (
    from: number,
    to: number,
    partKeys: string[],
    partHtml: string,
    split: number,
    skip: number,
  ): number[] | undefined => {
    if (html(from, split) + html(split + skip, to) !== partHtml)
      return undefined;
    const before = keys(from, split);
    const after = keys(split + skip, to);
    if (!sameKeys([...before, ...after], partKeys)) return undefined;
    return [...locate(from, split, before), ...locate(split + skip, to, after)];
  };

  const skipInert = (at: number, end: number): number => {
    const trimmed = (lines[at] ?? "").trim();
    if (trimmed === "") return at + 1;
    if (trimmed.startsWith("<!--")) {
      let close = at;
      while (close < end && !(lines[close] ?? "").includes("-->")) close++;
      return Math.min(close + 1, end);
    }
    return at + 1;
  };

  const advanceInert = (
    from: number,
    end: number,
    remaining: string[],
  ): number => {
    let at = from;
    while (at + 1 < end) {
      const next = skipInert(at, end);
      if (next <= at || next >= end || keys(at, next).length > 0) break;
      if (!sameKeys(keys(next, end), remaining)) break;
      at = next;
    }
    return at;
  };

  const findEnd = (
    start: number,
    from: number,
    end: number,
    target: string[],
  ): number => {
    for (let e = from; e <= end; e++)
      if (sameKeys(keys(start, e).slice(0, target.length), target)) return e;
    return from;
  };

  const scanStarts = (
    start: number,
    end: number,
    partKeys: string[],
  ): number[] => {
    const starts: number[] = [];
    let prevEnd = start;
    for (let i = 0; i < partKeys.length; i++) {
      const [first] = trimBlankRange(lines, prevEnd, end);
      const line = advanceInert(first, end, partKeys.slice(i));
      starts.push(Math.min(line + 1, end));
      prevEnd = findEnd(
        start,
        Math.max(prevEnd + 1, line + 1),
        end,
        partKeys.slice(0, i + 1),
      );
    }
    return starts;
  };

  const locate = (from: number, to: number, partKeys: string[]): number[] => {
    if (partKeys.length === 0) return [];
    const [start, end] = trimBlankRange(lines, from, to);
    if (end - start <= 1) return partKeys.map(() => start + 1);
    if (partKeys.length === 1) return [advanceInert(start, end, partKeys) + 1];
    const partHtml = html(start, end);
    for (const split of candidateSplits(lines, start, end, true, 12)) {
      const res = trySplit(start, end, partKeys, partHtml, split, 1);
      if (res) return res;
    }
    for (const split of candidateSplits(lines, start, end, false, 8)) {
      const res = trySplit(start, end, partKeys, partHtml, split, 0);
      if (res) return res;
    }
    return scanStarts(start, end, partKeys);
  };

  return locate(0, lines.length, whole.map(blockKey));
}

/** Blocks of a Markdown document, parsed with Bun's CommonMark+GFM parser:
 * paragraphs, headings, list item contents, block-quote contents, GFM table
 * rows, and visible HTML text outside comments are blocks; fenced and indented
 * code keeps its body whole (without the fence info string). */
export function markdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.split(EOL_SPLIT);
  const fm = frontmatterLineCount(lines);
  const bodyLines =
    fm > 0 ? [...Array<string>(fm).fill(""), ...lines.slice(fm)] : lines;
  const parsed = parseBlocks(bodyLines.join("\n"));
  if (parsed.length === 0) return [];
  const starts = locateBlockLines(bodyLines, parsed);
  return parsed.map((block, index) => ({
    ...block,
    line: starts[index] ?? 1,
  }));
}
