---
release: minor
---

### Added

- Compare test reports for signs of removed tests, new skips and smaller reported assertion counts.
  The comparison names undecided matches and refuses invalid reports, repeated files
  and copies of the same XML text. Supply disjoint shard inventories.
  A quiet report does not prove that all tests still run or check the same things.
