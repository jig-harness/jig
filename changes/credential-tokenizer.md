---
release: patch
---

### Fixed

- Credential masking no longer leaves part of a value in clear when a quote
  is left unclosed before the next credential assignment, when a value
  continues past a backslash at the end of a line, or when a quoted segment
  after a bare prefix spans lines. The masker and the dispatcher's process
  spool now read credential values with one shared grammar, so the spool
  never cuts its output inside a value the masker would read on, and the
  `}` and `]` that close a structure around a masked quoted value are kept.
  Where a value's end is ambiguous, more is masked, never less: an unclosed
  quote masks the rest of the text, and the next assignment's key stays
  readable.
