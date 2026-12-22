import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";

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
const EOL = String.raw`(?:\r\n|\r(?!\n)|\n)`;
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

/** One block of Markdown as the gate reads it: its text on one line and where it starts. */
export interface MarkdownBlock {
  text: string;
  line: number;
  /** Whether the block is code, whose text readers see literally. */
  code: boolean;
}

interface SourceLine {
  text: string;
  line: number;
}

const BLANK = /^[ \t]*$/;
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;
const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/;
const SETEXT_UNDERLINE = /^(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_MARKER = /^([-+*]|(\d{1,9})[.)])(?:[ \t]+(.*)|$)/;
const DELIMITER_CELL = /^:?-+:?$/;
const BLOCK_QUOTE = /^ {0,3}>[ \t]?/;

/** A line's first non-space content and the columns before it, up to three. */
function shallowContent(line: string): { indent: number; rest: string } | null {
  let indent = 0;
  let at = 0;
  for (; at < line.length; at++) {
    if (line[at] === " ") indent++;
    else if (line[at] === "\t") indent += 4 - (indent % 4);
    else break;
  }
  if (indent > 3) return null;
  return { indent, rest: line.slice(at) };
}

/** `line` with `columns` leading columns removed, or `null` if it has fewer. */
function stripColumns(line: string, columns: number): string | null {
  let col = 0;
  let at = 0;
  while (at < line.length && col < columns) {
    if (line[at] === " ") {
      col++;
      at++;
    } else if (line[at] === "\t") {
      col += 4 - (col % 4);
      at++;
    } else break;
  }
  if (col < columns) return null;
  return `${" ".repeat(col - columns)}${line.slice(at)}`;
}

/** The opening fence of `rest`, or `undefined`. */
function fenceOpening(
  rest: string,
): { char: string; length: number } | undefined {
  const match = FENCE_OPEN.exec(rest);
  if (!match) return undefined;
  const run = match[1] as string;
  if (run[0] === "`" && (match[2] ?? "").includes("`")) return undefined;
  return { char: run[0] as string, length: run.length };
}

/** Whether a line closes the fence opened with `char` and `length`. */
function closesFence(rest: string, char: string, length: number): boolean {
  const run = /^(`+|~+)[ \t]*$/.exec(rest);
  return (
    run !== null && run[1]?.[0] === char && (run[1]?.length ?? 0) >= length
  );
}

/** A list item's marker on a shallow line: what it opens and its content. */
function listOpening(rest: string): {
  marker: string;
  ordered: boolean;
  number: number;
  content: string;
  contentIndent: number;
} | null {
  const match = LIST_MARKER.exec(rest);
  if (!match) return null;
  const marker = match[1] as string;
  const ordered = match[2] !== undefined;
  const number = ordered ? Number.parseInt(match[2] as string, 10) : 0;
  // The marker must be followed by whitespace or end the line.
  const after = rest.slice(marker.length);
  if (after.length > 0 && !/^[ \t]/.test(after)) return null;
  const spaces = /^[ \t]*/.exec(after)?.[0] ?? "";
  // Five or more spaces after the marker leave four as indented content.
  const width = spaces.length === 0 ? 1 : spaces.length > 4 ? 1 : spaces.length;
  const content =
    spaces.length > 4 ? after.slice(1) : after.slice(spaces.length);
  return {
    marker,
    ordered,
    number,
    content,
    contentIndent: marker.length + width,
  };
}

function isThematicBreak(rest: string): boolean {
  return THEMATIC_BREAK.test(rest);
}

/** Whether `rest` starts a block that can interrupt an open paragraph. */
function interruptsParagraph(rest: string): boolean {
  if (ATX_HEADING.test(rest) || fenceOpening(rest) !== undefined) return true;
  if (rest.startsWith(">") || isThematicBreak(rest)) return true;
  if (rest.startsWith("<!--")) return true;
  const item = listOpening(rest);
  if (item) {
    if (item.content.trim() === "") return false;
    return !item.ordered || item.number === 1;
  }
  return false;
}

/** Split a GFM table row into its cells, by unescaped pipes. */
function tableCells(text: string): string[] {
  const trimmed = text.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let at = 0; at < trimmed.length; at++) {
    const char = trimmed[at] as string;
    if (char === "\\" && trimmed[at + 1] === "|") {
      cell += "\\|";
      at++;
    } else if (char === "|") {
      cells.push(cell);
      cell = "";
    } else cell += char;
  }
  cells.push(cell);
  return cells;
}

/** Whether `header` and `delimiter` form a GFM table header and delimiter row. */
function tableStart(
  header: SourceLine | undefined,
  delimiter: SourceLine | undefined,
): boolean {
  if (!header || !delimiter) return false;
  const h = shallowContent(header.text);
  const d = shallowContent(delimiter.text);
  if (!h || !d || !h.rest.includes("|")) return false;
  if (
    !/^[ \t]*(?=[^|]*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(
      d.rest,
    )
  )
    return false;
  const headerCells = tableCells(h.rest);
  const delimiterCells = tableCells(d.rest);
  return (
    headerCells.length === delimiterCells.length &&
    delimiterCells.every((cell) => DELIMITER_CELL.test(cell.trim()))
  );
}

/** Whether a paragraph's lines leave a code span open at their end. */
function openCodeSpan(lines: string[]): boolean {
  const text = lines.join("\n");
  for (let at = 0; at < text.length; ) {
    if (text[at] === "\\") {
      at += 2;
      continue;
    }
    if (text[at] !== "`") {
      at++;
      continue;
    }
    let run = 0;
    while (text[at + run] === "`") run++;
    let close = at + run;
    let found = -1;
    while (close < text.length) {
      if (text[close] !== "`") {
        close++;
        continue;
      }
      let length = 0;
      while (text[close + length] === "`") length++;
      if (length === run) {
        found = close + length;
        break;
      }
      close += length;
    }
    if (found < 0) return true;
    at = found;
  }
  return false;
}

/** Blocks of a Markdown document, in order: paragraphs, headings, list item
 * contents and block-quote contents are blocks, fenced and indented code is
 * kept whole, GFM tables are rows, and HTML comment blocks are dropped. */
export function markdownBlocks(source: string): MarkdownBlock[] {
  const lines: SourceLine[] = source.split(/\r?\n/).map((text, index) => ({
    text,
    line: index + 1,
  }));
  let from = 0;
  if (lines[0]?.text === "---") {
    const end = lines.findIndex(
      (entry, index) => index > 0 && entry.text === "---",
    );
    if (end > 0) from = end + 1;
  }
  const out: MarkdownBlock[] = [];
  parseBlocks(lines, from, lines.length, out, 0);
  return out;
}

/** Parse the blocks of `lines[from, to)` into `out`. */
function parseBlocks(
  lines: SourceLine[],
  from: number,
  to: number,
  out: MarkdownBlock[],
  depth: number,
): void {
  let at = from;
  const add = (text: string, line: number, code = false): void => {
    const normalized = text.replace(/\s+/g, " ").trim();
    if (normalized) out.push({ text: normalized, line, code });
  };
  while (at < to) {
    const entry = lines[at] as SourceLine;
    if (BLANK.test(entry.text)) {
      at++;
      continue;
    }
    const shallow = shallowContent(entry.text);
    if (!shallow) {
      // Indented code: four columns past its container.
      const code: string[] = [];
      const start = entry.line;
      while (at < to) {
        const current = lines[at] as SourceLine;
        if (BLANK.test(current.text)) {
          code.push("");
          at++;
          continue;
        }
        const stripped = stripColumns(current.text, 4);
        if (stripped === null) break;
        code.push(stripped.trim());
        at++;
      }
      add(code.join(" "), start, true);
      continue;
    }
    const { rest } = shallow;
    if (depth < 64 && rest.startsWith(">")) {
      // Block quote: marked lines, and lazy continuations of a quoted paragraph.
      const quote: SourceLine[] = [];
      let canLazy = false;
      let fence: { char: string; length: number } | undefined;
      while (at < to) {
        const current = lines[at] as SourceLine;
        if (BLANK.test(current.text)) break;
        const marked = BLOCK_QUOTE.exec(current.text);
        if (marked) {
          const body = current.text.slice(marked[0].length);
          quote.push({ text: body, line: current.line });
          at++;
          if (fence) {
            const inner = shallowContent(body)?.rest ?? "";
            if (closesFence(inner, fence.char, fence.length)) {
              fence = undefined;
              canLazy = false;
            }
          } else {
            const inner = shallowContent(body);
            if (inner) {
              const opened = fenceOpening(inner.rest);
              if (opened) {
                fence = opened;
                canLazy = false;
              } else {
                canLazy =
                  !BLANK.test(inner.rest) &&
                  !ATX_HEADING.test(inner.rest) &&
                  !isThematicBreak(inner.rest) &&
                  !inner.rest.startsWith("<!--");
              }
            }
          }
          continue;
        }
        if (canLazy && fence === undefined) {
          const lazy = shallowContent(current.text);
          if (!lazy || !interruptsParagraph(lazy.rest)) {
            quote.push({ text: current.text.trim(), line: current.line });
            at++;
            continue;
          }
        }
        break;
      }
      parseBlocks(quote, 0, quote.length, out, depth + 1);
      continue;
    }
    const item = depth < 64 ? listOpening(rest) : null;
    if (item) {
      const itemLines: SourceLine[] = [];
      const startLine = entry.line;
      const contentIndent = shallow.indent + item.contentIndent;
      itemLines.push({ text: item.content, line: startLine });
      at++;
      let fence: { char: string; length: number } | undefined;
      let canLazy = item.content.trim() !== "";
      let afterBlank = false;
      const updateFence = (text: string): void => {
        if (fence) {
          const inner = shallowContent(text);
          if (inner && closesFence(inner.rest, fence.char, fence.length)) {
            fence = undefined;
            canLazy = false;
          }
          return;
        }
        const inner = shallowContent(text);
        if (!inner) return;
        const opened = fenceOpening(inner.rest);
        if (opened) {
          fence = opened;
          canLazy = false;
        } else if (
          BLANK.test(inner.rest) ||
          ATX_HEADING.test(inner.rest) ||
          isThematicBreak(inner.rest) ||
          inner.rest.startsWith("<!--")
        ) {
          canLazy = false;
        } else if (listOpening(inner.rest)) {
          canLazy = false;
        } else canLazy = true;
      };
      updateFence(item.content);
      while (at < to) {
        const current = lines[at] as SourceLine;
        if (BLANK.test(current.text)) {
          let next = at + 1;
          while (next < to && BLANK.test((lines[next] as SourceLine).text))
            next++;
          if (next >= to) break;
          const nextLine = lines[next] as SourceLine;
          if (stripColumns(nextLine.text, contentIndent) !== null) {
            while (at < next) {
              itemLines.push({
                text: "",
                line: (lines[at] as SourceLine).line,
              });
              at++;
            }
            afterBlank = true;
            continue;
          }
          break;
        }
        const stripped = stripColumns(current.text, contentIndent);
        if (stripped !== null) {
          itemLines.push({ text: stripped, line: current.line });
          at++;
          afterBlank = false;
          updateFence(stripped);
          continue;
        }
        if (fence || afterBlank || !canLazy) break;
        const lazy = shallowContent(current.text);
        if (!lazy || interruptsParagraph(lazy.rest) || listOpening(lazy.rest))
          break;
        itemLines.push({ text: current.text.trim(), line: current.line });
        at++;
      }
      parseBlocks(itemLines, 0, itemLines.length, out, depth + 1);
      continue;
    }
    const opened = fenceOpening(rest);
    if (opened) {
      const start = entry.line;
      const parts: string[] = [entry.text.trim()];
      at++;
      while (at < to) {
        const current = lines[at] as SourceLine;
        parts.push(current.text.trim());
        at++;
        const inner = shallowContent(current.text);
        if (inner && closesFence(inner.rest, opened.char, opened.length)) break;
      }
      add(parts.join(" "), start, true);
      continue;
    }
    if (ATX_HEADING.test(rest)) {
      add(rest, entry.line);
      at++;
      continue;
    }
    if (isThematicBreak(rest)) {
      at++;
      continue;
    }
    if (rest.startsWith("<!--")) {
      // HTML comment block: invisible to the reader, through its closing line.
      while (at < to) {
        const current = lines[at] as SourceLine;
        at++;
        if (current.text.includes("-->")) break;
      }
      continue;
    }
    if (tableStart(entry, lines[at + 1]) && at + 1 < to) {
      // GFM table: each row is a block, ending at a blank or another block.
      const start = entry.line;
      add(shallow.rest, start);
      at += 2;
      while (at < to) {
        const current = lines[at] as SourceLine;
        if (BLANK.test(current.text)) break;
        const row = shallowContent(current.text);
        if (!row || interruptsParagraph(row.rest) || fenceOpening(row.rest))
          break;
        add(row.rest, current.line);
        at++;
      }
      continue;
    }
    // Paragraph: lines until a blank, a setext underline, a table or a block
    // that interrupts it. A setext underline makes the paragraph a heading.
    const paragraph: SourceLine[] = [];
    let headingLine: number | undefined;
    while (at < to) {
      const current = lines[at] as SourceLine;
      if (BLANK.test(current.text)) break;
      const inner = shallowContent(current.text);
      if (!inner) {
        // Indented code cannot interrupt a paragraph: it stays text.
        paragraph.push({ text: current.text.trim(), line: current.line });
        at++;
        continue;
      }
      if (paragraph.length > 0 && SETEXT_UNDERLINE.test(inner.rest)) {
        headingLine = paragraph[0]?.line;
        at++;
        break;
      }
      if (
        paragraph.length > 0 &&
        tableStart(current, lines[at + 1]) &&
        at + 1 < to
      )
        break;
      if (paragraph.length > 0 && interruptsParagraph(inner.rest)) {
        // A comment opener inside a code span on the paragraph's earlier lines
        // is literal text, not an HTML comment block.
        if (
          !(
            inner.rest.startsWith("<!--") &&
            openCodeSpan(paragraph.map((part) => part.text))
          )
        )
          break;
      }
      paragraph.push({ text: inner.rest.trim(), line: current.line });
      at++;
    }
    const text = paragraph.map((part) => part.text).join(" ");
    add(text, headingLine ?? paragraph[0]?.line ?? entry.line);
  }
}
