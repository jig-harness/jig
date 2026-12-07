---
release: patch
---

### Fixed

- The hub's hourly reconciliation sweep (`world:sweep`) now records that it
  finished (the job's finish time) even when it leaves targets unconfirmed;
  it still reports those repositories and queues as `stale`. The active
  targets' re-validation does the same. A pull request held over the hub's fact cap
  counts as read, so it no longer fails every sweep. A chunk that meets a
  locked store keeps the progress it saved, releases its lease and yields,
  instead of failing as `busy`.
- A marked read whose target the forge does not find (HTTP 404, for example
  a repository the hub's GitHub App cannot see) now backs off like a
  timed-out read: one minute, doubling up to 15 minutes. Before, `world:marked`
  took the target again every 30 seconds and stopped before reading other due
  targets.
- The active targets' re-validation (`world:active`) starts a read only while
  its 30-second chunk has room for the read and the checkpoint, and bounds
  each read, so it no longer fails at the chunk's deadline.
