---
release:
  hub: patch
---

### Fixed

- An issue that a person starts is no longer dropped when the Hub cannot tell,
  before a machine claims it, what some other pull request closes. The Hub
  reads the issue again a minute later, and after a longer wait each time that
  read fails. The same offer then goes on, unless the issue names an open pull
  request that closes it. If the offer ends all the same, Work says that
  Dispatch starts the issue.
