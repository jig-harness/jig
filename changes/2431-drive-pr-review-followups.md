---
release: patch
---

### Fixed

- `drive-pr`'s structural-churn evidence now keeps the full pruned round
  history in the ledger (including an explicit empty list), withdraws every
  measured entry of a judged round when the pull request moves, records an
  unknown finding severity as unmeasured rather than non-severe, validates
  `judged` facts strictly, reports standing churn parks and their actionable
  keys before reviewer gates, and retries transient brake stops. When the
  ledger loses evidence and the brake cannot rule out a trip, the drive
  stops for inspection.
  **Consumer action:** required at instructions. After this stop, inspect
  the recent rounds and run
  `jig skill drive-pr drive-state clear-churn-evidence-lost [PR]`
  in the drive's checkout before re-arming.
