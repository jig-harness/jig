---
release: patch
---

### Fixed

- `file-deferred.ts` opens each finding it files into a pull request's
  follow-up issue with a heading naming the finding by its first line of
  prose. HTML comment markers (escaped or not, on one line or several) and
  the reviewer's severity line are skipped, while prose that opens with a bold
  severity word is kept. When no quoted line is prose, the reason recorded for
  the deferral is used, so a finding from a reviewer that opens its comments
  with markers is no longer named `&lt;!-- … -->`. **Consumer action:** none.
