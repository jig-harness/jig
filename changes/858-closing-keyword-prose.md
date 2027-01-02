---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `drive-pr`'s `mark-ready` now compares the issues a pull request's merge
  would close (GitHub's `closingIssuesReferences`) with the item its branch,
  top-level closing lines and work-batch inventory name. The check names
  unintended closing references and refuses Ready until they are removed
  from GitHub. It also checks PRs already recorded as Ready.
  The out-of-tree follow-ups guidance warns against closing keywords before
  another issue's reference in prose. **Consumer action:** none.
