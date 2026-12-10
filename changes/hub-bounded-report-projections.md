---
release: patch
---

### Fixed

- A host's report no longer stalls the hub for seconds while it rebuilds the
  host's dashboard projection from all retained history: a projection keeps
  the newest rows of each kind, so a busy host costs the hub the same on its
  thirtieth day as on its first. Stored projections rebuild once on upgrade.
- The hub clears a webhook delivery's body as soon as it is applied, instead
  of keeping it a day, so applied bodies no longer add gigabytes to its
  database on a busy host. The database file keeps its earlier size until
  compacted, since freed pages are reused rather than returned to the disk.
  The first start after the upgrade builds a new index over the host
  reports, which can take some seconds on a large database before the hub
  answers.
