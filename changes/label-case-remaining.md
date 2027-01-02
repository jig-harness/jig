---
release:
  harness: patch
  hub: patch
---

### Fixed

- Label comparisons in the Hub's edited-issue and pull-request takeover checks,
  the browser's dispatch checks and the `work-batch` skill now ignore case, as
  GitHub and the tracker label rules do. A pickup, hold or drive label whose
  casing differs is recognised as carried, and a batch size, repository,
  type or follow-up label is read in any case.
