---
release:
  harness: patch
  hub: patch
---

### Fixed

- The host dispatcher now keeps account quota readings across restarts in a
  private state file keyed by an opaque account digest (storing no credential,
  path, email address, or provider organization ID), renews idle readings for
  every quota-readable runner without waiting for a launch, preserves known
  readings when a read fails, and stops reporting any usage window whose reset
  time has passed. **Consumer action:** none.
