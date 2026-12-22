// Scope: text as one Markdown inline code span, shared by the reports and the
// audit's record writers so a finding's words stay literal wherever they are
// posted.

/** `text` on one line, fenced by more backticks than any run in it, padded when it starts or ends with one. */
export function inlineCode(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const longest = (flat.match(/`+/g) ?? []).reduce(
    (most, run) => Math.max(most, run.length),
    0,
  );
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}
