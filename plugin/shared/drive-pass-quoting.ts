/** How the outer shell rewrites a word before a child shell reads it. */

/**
 * Marks the place in a word where the outer shell substitutes text that the
 * command line does not show. A command line cannot carry this byte itself.
 */
export const EXPANDED = "\0";

const PARAMETER_START = /[A-Za-z_0-9@*#?$!\-[]/;

/** The marker when a `$` before `next` expands a parameter, else nothing. */
export function parameterMark(ch: string, next: string | undefined): string {
  return ch === "$" && PARAMETER_START.test(next ?? "") ? EXPANDED : "";
}

const HEREDOC_EXPANSION = /\$[A-Za-z_0-9{(@*#?$!\-[]|`/;

/**
 * The text a shell reads from an expanding heredoc, or null when the outer
 * shell substitutes into it.
 */
export function expandingHereDocText(body: string): string | null {
  let expands = false;
  const text = body.replace(
    /\\([$`\\\n])|\$[\s\S]|`/g,
    (match, escaped: string | undefined) => {
      if (escaped !== undefined) return escaped === "\n" ? "" : escaped;
      if (HEREDOC_EXPANSION.test(match)) expands = true;
      return match;
    },
  );
  return expands ? null : text;
}

const ANSI_C_LETTERS: Record<string, string> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

const ANSI_C_CODE =
  /^(?:([0-7]{1,3})|x\{([0-9A-Fa-f]+)\}|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|c([\s\S]))/;

function ansiCNumber(match: RegExpExecArray): number {
  const [, octal, braced, hex, short, long, control] = match;
  if (control !== undefined)
    return control === "?" ? 0x7f : control.charCodeAt(0) & 0x1f;
  if (octal !== undefined) return Number.parseInt(octal, 8) & 0xff;
  const byte = braced ?? hex;
  if (byte !== undefined) return Number.parseInt(byte.slice(-2), 16);
  return Number.parseInt(short ?? long ?? "0", 16);
}

/** Decode the Bash `$'...'` escape that starts at the backslash at `start`. */
export function decodeAnsiCEscape(
  src: string,
  start: number,
): { text: string; next: number } {
  const letter = src[start + 1] ?? "";
  const simple = ANSI_C_LETTERS[letter];
  if (simple !== undefined) return { text: simple, next: start + 2 };
  const match = ANSI_C_CODE.exec(src.slice(start + 1, start + 13));
  if (match === null) return { text: `\\${letter}`, next: start + 2 };
  const code = ansiCNumber(match);
  const text = code <= 0x10ffff ? String.fromCodePoint(code) : "�";
  return { text, next: start + 1 + match[0].length };
}
