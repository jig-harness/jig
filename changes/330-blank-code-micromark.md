---
release:
  plugin: patch
---

### Fixed

- `blankCode` in [`lib/files.ts`](../lib/files.ts) now locates code from
  CommonMark 0.31.2 and GitHub Flavored Markdown (tables, strikethrough)
  source-offset tokens using a vendored `micromark` 4 bundle
  (`lib/vendor/micromark.mjs`, MIT License, recorded in `NOTICE` and
  `plugin/NOTICE`) instead of recovering offsets from `Bun.markdown` with
  Private Use Area markers and a hand-written block scanner. For every
  document, length, line count, and `\n`/`\r\n`/`\r` line endings stay
  unchanged; every fenced code block (empty, unclosed, or nested), indented
  code block, inline code span, and backtick code span inside a CommonMark link
  reference definition label or resolved full-reference link label (up to
  `micromark`'s 999-UTF-16-code-unit label limit, covering every 999-byte
  UTF-8 and 999-character Basic Multilingual Plane label plus Unicode-folded
  labels, with no Private Use Area limit) becomes ASCII spaces, while prose,
  HTML blocks (types 1–7), inline HTML, autolinks, and enclosing container
  markers stay intact.
