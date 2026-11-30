---
release: patch
---

### Fixed

- Credential masking no longer leaves part of a value in clear when a quote
  is left unclosed before the next credential assignment, when a value
  continues past a backslash at the end of a line, when a quoted segment
  after a bare prefix spans lines, or when another credential key is glued
  into the value. The masker and the dispatcher's process spool now read
  credential values with one shared grammar, so the spool never cuts its
  output inside a value the masker would read on, and the `}` and `]` that
  close a structure around a masked quoted value are kept. Where a value's
  end is ambiguous, more is masked, never less, while the next assignment's
  key stays readable and the lines after a `"TOKEN=$TOKEN"` or a JSON log
  message survive. The grammar also keeps its continuation state beyond the
  bounded bracket-depth stand-in and when an inferred enclosing quote is
  followed by punctuation, preventing those paths from exposing a suffix.
- The exact secrets a launch remembers for masking are no longer evicted
  after 256 per process, so none a later record could print is forgotten
  while the launch runs. Instead a provider account's credential command
  whose output holds more than 256 distinct values is refused as
  `unauthorized`, and none of that output is remembered: the launch fails
  rather than run with that output only partly masked. Its output is read a
  line at a time and reading stops at the first value over the limit, so a
  command that floods its output cannot exhaust the dispatcher's memory
  first.
