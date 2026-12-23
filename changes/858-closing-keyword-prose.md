---
release: patch
---

### Fixed

- `drive-pr`'s `mark-ready` now compares the issues a pull request's merge
  would close (GitHub's `closingIssuesReferences`) with the item its branch,
  top-level closing lines and work-batch inventory name. An extra issue named
  after a closing keyword in the description is reported and the description
  is rewritten to reference it instead of closing it; when the description
  cannot be rewritten the transition refuses, naming each extra issue. The
  out-of-tree follow-ups guidance warns against closing keywords before
  another issue's reference in prose. **Consumer action:** none.
