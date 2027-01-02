---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A hosted follow-up verifies each acceptance criterion of the issue bound to
  its Hub pickup against the merged work and settles that issue even when the
  pull request only says `Refs` or names no link. The standalone follow-up
  keeps its existing link policy.
