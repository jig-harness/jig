---
release:
  plugin: patch
  harness: patch
---

### Fixed

- Drives that resume a Claude session no longer read a usage limit or sign-in
  refusal from an earlier run as the new pass's own. One whose timestamp
  cannot place it after the pass started is treated as an ordinary failed
  pass. When a sign-in retry succeeds, the drive still reports the latest usage
  limit recorded during the pass.
- A stop, pause or takeover that arrives while a drive scans existing agent
  sessions now prevents the next review or repair pass from starting. A review
  pass stopped this way does not count against the attempts on that commit.
