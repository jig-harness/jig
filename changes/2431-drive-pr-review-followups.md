---
release: patch
---

### Fixed

- `drive-pr`'s structural-churn evidence now keeps the full pruned round
  history in the ledger (including an explicit empty list), withdraws every
  measured entry of a judged round when the pull request moves, records an
  unknown finding severity as unmeasured rather than non-severe, validates
  `judged` facts strictly, reports standing churn parks before reviewer
  gates, retries transient brake stops, and clears the cut-evidence marker
  after it is reported so re-arming does not repeat `INDETERMINATE`
  indefinitely.
  **Consumer action:** none.
