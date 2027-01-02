---
release:
  hub: patch
---

### Fixed

- The Hub shows a repository with more than 10,000 open items. The dashboard,
  `jig hub snapshot` and `jig hub work list` go through all of them in pages;
  before, the Hub refused the snapshot and the second page of the list, and
  only said that it was busy.
- Running work comes first in a snapshot, however long it has been quiet, so
  `jig hub watch` no longer leaves it out of a list that it cuts at 500 rows.
