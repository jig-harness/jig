### Fixed

- `blankCode` in [`lib/files.ts`](../lib/files.ts) now masks every fenced code
  block even when a document mixes empty fenced blocks with many other fenced
  blocks, masks full reference link labels whose link text holds brackets, code
  spans, or more than 999 bytes, recognises link reference definitions after
  list items, Setext headings, blockquote interruptions, HTML blocks, and
  indented code blocks without an intervening blank line, closes list-contained
  fences and HTML blocks on unindented lines, strips nested blockquote markers
  when flattening multiline labels, matches closing-fence blockquote depth and
  list indent, and masks 999-byte reference links regardless of definition order
  or punctuation and whitespace padding.
