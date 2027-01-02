---
release:
  harness: patch
---

### Fixed

- Follow-up facts and Hub follow-up publishing now treat `Part of <key>` as a
  declaration only at the start of a line (outside quotes, code and comments),
  so mid-sentence mentions such as "Supersedes the forecast part of #1715." are
  not read as epics or partial-delivery links.
- Hub follow-up publishing now reads every key of a `Part of` or closing list
  (`Part of #123, #12`), and reads both phrases only where the description
  shows them, so a line in a code block or an HTML comment neither closes an
  issue nor keeps it open.
- Follow-up facts now verify each candidate key from `Part of <key>` against
  the configured tracker, dropping pull requests and non-epic items from
  `epics` and keeping any key the tracker could not check with a note in
  `notes`. A key the tracker says is no issue is also dropped from the merge's
  links and closed items, whatever else names it.
