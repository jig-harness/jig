---
release:
  hub: patch
---

### Fixed

- Relay's Queue leaves out a Linear issue once an open or draft pull request
  is linked to it, as it already did for GitHub issues. A claim that sets only
  an assignee leaves the issue's workflow queued, so the issue stayed in Queue
  while its work was under way. A closed pull request alone still leaves it
  queued. An issue linked to more pull requests than its row can name keeps
  its open and draft ones in the row, so Queue still sees them.
