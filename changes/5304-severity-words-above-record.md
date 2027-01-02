---
release:
  hub: patch
---

### Fixed

- The hub no longer reads a submitted review as clean when a line of its text
  opens with a severe label, such as `**Critical**:`, `High severity:` or
  `P1:`, or says that the review is incomplete, while the record below it holds
  no such finding. The pull request stays unready with "the findings in the
  reviewer's summary" as what the hub could not read. The same words inside a
  sentence change nothing.
