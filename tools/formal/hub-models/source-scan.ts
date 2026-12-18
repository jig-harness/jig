/** How a language marks its comments; strings are always double-quoted with a
    backslash escape. */
export interface CommentSyntax {
  readonly line: string;
  readonly blockOpen: string;
  readonly blockClose: string;
  /** Whether a block comment may hold another. */
  readonly nested: boolean;
}

export const QUINT_SYNTAX: CommentSyntax = {
  line: "//",
  blockOpen: "/*",
  blockClose: "*/",
  nested: false,
};

export const LEAN_SYNTAX: CommentSyntax = {
  line: "--",
  blockOpen: "/-",
  blockClose: "-/",
  nested: true,
};

const blank = (piece: string) => piece.replace(/[^\n]/g, " ");

/** Where the block comment opened at `at` ends. */
function blockEnd(text: string, at: number, syntax: CommentSyntax): number {
  const { blockOpen, blockClose, nested } = syntax;
  let depth = 1;
  let end = at + blockOpen.length;
  while (end < text.length && depth > 0) {
    if (nested && text.startsWith(blockOpen, end)) {
      depth += 1;
      end += blockOpen.length;
    } else if (text.startsWith(blockClose, end)) {
      depth -= 1;
      end += blockClose.length;
    } else end += 1;
  }
  return end;
}

/** Where the string opened at `at` ends: past its closing quote, or at the
    line's end when it is not closed. */
function stringEnd(text: string, at: number): number {
  let end = at + 1;
  while (end < text.length && text[end] !== '"' && text[end] !== "\n")
    end += text[end] === "\\" ? 2 : 1;
  return Math.min(end + (text[end] === '"' ? 1 : 0), text.length);
}

/** Where the line comment at `at` ends: before the line's newline. */
function lineEnd(text: string, at: number): number {
  const newline = text.indexOf("\n", at);
  return newline === -1 ? text.length : newline;
}

/** The end of the comment or string that starts at `at`, if one does. */
function skippedEnd(
  text: string,
  at: number,
  syntax: CommentSyntax,
): number | undefined {
  if (text.startsWith(syntax.blockOpen, at)) return blockEnd(text, at, syntax);
  if (text.startsWith(syntax.line, at)) return lineEnd(text, at);
  if (text[at] === '"') return stringEnd(text, at);
  return undefined;
}

/** The source with every comment and string literal blanked (newlines kept),
    found in one pass so a comment marker inside a string and a quote inside a
    comment are each read for what they are. */
export function blankCommentsAndStrings(
  text: string,
  syntax: CommentSyntax,
): string {
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    const end = skippedEnd(text, at, syntax);
    out.push(end === undefined ? (text[at] ?? "") : blank(text.slice(at, end)));
    at = end ?? at + 1;
  }
  return out.join("");
}
