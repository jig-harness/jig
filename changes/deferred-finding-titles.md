---
release: patch
---

### Fixed

- `file-deferred.ts` titles the issue it files for a deferred finding after
  the finding's first line of prose. Lines that hold only HTML comment
  markers (escaped or not) and the reviewer's severity line are skipped. When
  no quoted line is prose, the reason recorded for the deferral is used, so a
  finding from a reviewer that opens its comments with markers is no longer
  filed as `Deferred from PR #N: &lt;!-- … -->`. **Consumer action:** none.
