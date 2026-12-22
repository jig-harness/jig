---
release: patch
---

### Fixed

- `drive-pr` now records each fix-dependent summary-finding answer's commit
  head and tree-verification status in drive state (`summaryAnswers`). When a
  re-emitted summary finding already has verified answers at two distinct
  heads, or is body-sourced with a verified answer that cannot count at its
  reviewed head, verifying the fix on the current tree now parks the finding
  with that head history as its reason instead of posting a third identical
  answer; a finding whose verification fails stays actionable.
