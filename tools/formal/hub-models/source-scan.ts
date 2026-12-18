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

/** The source with every comment and string literal blanked (newlines kept),
    found in one pass so a comment marker inside a string and a quote inside a
    comment are each read for what they are. */
export function blankCommentsAndStrings(
  text: string,
  syntax: CommentSyntax,
): string {
  const out: string[] = [];
  const blank = (piece: string) => piece.replace(/[^\n]/g, " ");
  let at = 0;
  while (at < text.length) {
    if (text.startsWith(syntax.blockOpen, at)) {
      let depth = 1;
      let end = at + syntax.blockOpen.length;
      while (end < text.length && depth > 0) {
        if (syntax.nested && text.startsWith(syntax.blockOpen, end)) {
          depth += 1;
          end += syntax.blockOpen.length;
        } else if (text.startsWith(syntax.blockClose, end)) {
          depth -= 1;
          end += syntax.blockClose.length;
        } else end += 1;
      }
      out.push(blank(text.slice(at, end)));
      at = end;
    } else if (text.startsWith(syntax.line, at)) {
      const newline = text.indexOf("\n", at);
      const end = newline === -1 ? text.length : newline;
      out.push(blank(text.slice(at, end)));
      at = end;
    } else if (text[at] === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"' && text[end] !== "\n")
        end += text[end] === "\\" ? 2 : 1;
      end = Math.min(end + (text[end] === '"' ? 1 : 0), text.length);
      out.push(blank(text.slice(at, end)));
      at = end;
    } else {
      out.push(text[at] ?? "");
      at += 1;
    }
  }
  return out.join("");
}
