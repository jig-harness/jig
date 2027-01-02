---
unreleased: "repository documentation and internal tooling (.config, GLOSSARY.md, modules, tools)"
---

### Added

- [M11](../modules/M11-process-observability/README.md#what-happens-after-the-merge)
  states the practice for measuring a merged change's reversion or repair
  after the merge: declare the follow-up window, repository repair signal and
  thresholds first, keep stated reverts, stated repairs, candidate repairs,
  planned follow-ups and any later revision apart, count shares with
  denominators, bounds and coverage within one repository and one size band,
  treat a candidate as an unadjudicated lead, and pair the figure with every
  cost-per-delivery or convergence-speed claim.
- The glossary defines
  [post-merge repair](../GLOSSARY.md#post-merge-repair),
  [stated revert](../GLOSSARY.md#stated-revert),
  [stated repair](../GLOSSARY.md#stated-repair),
  [candidate repair](../GLOSSARY.md#candidate-repair) and
  [planned follow-up](../GLOSSARY.md#planned-follow-up).
- An experimental, read-only study
  ([tools/post-merge-outcomes/](../tools/post-merge-outcomes/README.md))
  reads local files and the recorded integration branch offline, maps squash,
  merge commit, rebase and direct units, replays the tree through the study cut
  to trace line ownership for the selected date range, and prints candidate
  rates by size band with bounds, coverage and the
  protocol digest, and prints a blind seeded audit sheet with sheet-bound
  grading. It ships with no release and no maturity requirement asks for it.
