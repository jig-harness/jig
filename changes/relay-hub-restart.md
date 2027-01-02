---
release:
  hub: patch
---

### Fixed

- A stopping Hub refuses Relay feed polls, so Work and Merge keep their last known rows marked stale until the feed catches up.
