---
release:
  hub: patch
---

### Fixed

- The Hub yields between batches of measurement upkeep. It seeks expired reports and approval receipts through existing indexes and reuses settled cycle-time totals until evidence changes.
