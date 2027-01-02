---
unreleased: "internal tooling, CI, or website only (lib, packages)"
---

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
  the matching link reference definitions) stays masked, including labels at
  CommonMark's 999-byte limit and documents with many such references.
