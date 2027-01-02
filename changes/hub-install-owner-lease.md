---
release:
  harness: minor
  hub: minor
---

### Added

- On a single-machine Hub install, use `owner-chores` to check the publisher's
  credentials and let the host acquire and renew owner leases for opted-in
  repositories. The Hub still needs a way to offer the chores and the host
  needs a way to run them before the lease can enable labels, notices or board
  updates.
