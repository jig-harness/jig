---
release:
  hub: minor
---

### Added

- A provisioned hosted Hub can add the partition of a host, repository or tracker while it runs. An interrupted addition is finished at the next start, and a backup that predates a partition restores it with every decision recorded in it.
