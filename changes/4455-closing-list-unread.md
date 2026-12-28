---
release: patch
---

### Fixed

- The Hub no longer starts work on an issue that an open pull request already
  closes when GitHub's list of the issues that the pull request closes was cut
  short or could not be read. What the list shows blocks the issue, further
  pages are read, and what stays hidden keeps only those issues waiting whose
  own list of closing pull requests does not rule the pull request out. The
  Hub reads such a pull request and such an issue again after a growing wait,
  and a whole list ends the wait at once. **Consumer action:** none.
