### Fixed

- `blankCode` in [`lib/files.ts`](../lib/files.ts) (used by the
  [M2 prose-facts checks](../modules/M2-generated-artifact-freshness/reference/prose-facts/README.md))
  now locates code blocks and inline code spans through Bun's CommonMark and
  GitHub Flavored Markdown parser instead of a hand-written line scanner. A
  table now ends when a list starts right after it, a pipe line over a
  delimiter-shaped line with a mismatched cell count no longer opens a table,
  and list items parse their own leaf blocks so headings and indented
  continuations keep code spans within the right block boundaries.
  Inline code inside shortcut, collapsed, and full reference link labels (and
  the matching link reference definitions) stays masked while keeping reference
  resolution intact across Unicode case folding and 999-byte CommonMark labels,
  so large sequences of code-labeled references do not exhaust the
  marked-render budget.
  Code the parser recognises but `blankCode` cannot map back to its source
  stays in the scanned text when the bounded number of marked renders runs out.
- `runShell` in [`lib/bounded-shell.ts`](../lib/bounded-shell.ts) now streams
  command output through `bun exec` on Windows as well as POSIX while
  [`lib/tree-root.ts`](../lib/tree-root.ts) stays the process-tree root, so
  verbose commands no longer buffer their full stdout and stderr in memory on
  Windows.
