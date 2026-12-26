### Fixed

- `blankCode` in [`lib/files.ts`](../lib/files.ts) now masks every fenced code
  block even when a document mixes empty fenced blocks with many other fenced
  blocks, masks full reference link labels whose link text holds brackets, code
  spans, or more than 999 bytes, recognises link reference definitions after
  list items (including zero-padded `01.`/`01)` paragraph interruptions),
  Setext headings, blockquote interruptions and exits, HTML blocks, and
  indented code blocks (including indented code that starts with `>` or list
  markers), applies CommonMark 4-column tab stops and relative 0–3 column
  container indentation bounds across nested blockquotes and lists, blanks
  literal `>` characters inside fenced and indented code blocks while keeping
  only enclosing blockquote markers, strips nested blockquote markers when
  flattening multiline labels, scales linearly on long fence and definition
  inputs, and masks 999-byte reference links regardless of definition order or
  punctuation and whitespace padding.
