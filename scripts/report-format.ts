// Scope: Markdown formatting shared by the nightly report and the selection
// audit report: code spans, table cells, list caps and GitHub's body limit,
// so the two reports cannot drift.

/** How many items one list shows before it says how many more there are. */
export const LIST_LIMIT = 40;

/** GitHub refuses an issue body or comment over 65,536 characters. */
export const BODY_LIMIT = 60_000;

/** The longest name or file path a list shows; more is cut before it is wrapped. */
export const NAME_LIMIT = 300;

/** Text as one Markdown code span, whatever it holds: one line, at most NAME_LIMIT characters, fenced by more backticks than any run in it. */
export function code(text: string): string {
  const all = text.replace(/\s+/g, " ").trim();
  const flat = all.length > NAME_LIMIT ? `${all.slice(0, NAME_LIMIT)}...` : all;
  const longest = Math.max(
    0,
    ...(flat.match(/`+/g) ?? []).map((r) => r.length),
  );
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** One table cell: pipes escaped and newlines flattened. */
export const cell = (text: string) =>
  text.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");

/** Cap a list at LIST_LIMIT lines, naming the rest. */
export function capLines(lines: readonly string[]): string[] {
  return capItems(lines, (line) => line);
}

/**
 * Cap a list at LIST_LIMIT items, naming the rest; `format` renders only the
 * items kept, so a long list is never formatted in full before the cut.
 */
export function capItems<T>(
  items: readonly T[],
  format: (item: T) => string,
): string[] {
  const shown = items.slice(0, LIST_LIMIT).map(format);
  return items.length <= LIST_LIMIT
    ? shown
    : [...shown, `- and ${items.length - LIST_LIMIT} more`];
}

/** Cut `text` between lines at BODY_LIMIT, appending `tail` when it was cut. */
export function cutBody(text: string, tail: string): string {
  if (text.length <= BODY_LIMIT) return text;
  const cut = text.lastIndexOf("\n", BODY_LIMIT);
  return `${text.slice(0, cut > 0 ? cut : BODY_LIMIT)}\n\n${tail}`;
}
