/** Splits a POSIX shell command line written with single quotes, as the jig command and the scheduler jobs write it. */
/** One shell word: single-quoted runs, backslash escapes and plain characters, with no space between. */
const SHELL_WORD = /(?:'[^']*'|\\.|[^\s'\\])+/g;

/**
 * The words of a POSIX shell command line as `quote` in `scheduler.ts` and
 * the harness's `jig` command writes them: single-quoted, a quote inside written
 * `'\''`, separated by spaces. Null for a quote left open.
 */
export function shellWords(text: string): string[] | null {
  // What no word takes is spaces, or a quote left open.
  if (text.replace(SHELL_WORD, "").trim() !== "") return null;
  return (text.match(SHELL_WORD) ?? []).map((word) =>
    word.replace(
      /'([^']*)'|\\(.)/g,
      (_, quoted: string | undefined, escaped: string | undefined) =>
        quoted ?? escaped ?? "",
    ),
  );
}
