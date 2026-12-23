---
release: patch
---

### Fixed

- `drive-pr`'s structural-churn evidence now keeps the full pruned round
  history on the ledger (keeping `roundPaths` within the 12-round window for
  existing readers and carrying overflow entries in `olderRoundPaths`, with an
  explicit empty `roundPaths` list), reconciles imported history with a
  returning clone's retained `lastEscalatedRound`, binds production
  `record-paths` writes to the counted round, rechecks the pull request after
  recording non-tripping measurements, withdraws every measured entry of an
  uncertified round when the pull request moves, records an unknown finding
  severity as unmeasured rather than non-severe, validates `judged` facts
  strictly, reports standing churn parks and their actionable keys before
  reviewer gates, retries transient brake stops (including polling through
  `HEAD_MOVED`), and stops for inspection when the ledger loses evidence and
  the brake cannot rule out a trip.
  **Consumer action:** required at instructions. After this stop, inspect
  the recent rounds and run
  `jig skill drive-pr drive-state clear-churn-evidence-lost [PR]`
  in the drive's checkout before re-arming.
