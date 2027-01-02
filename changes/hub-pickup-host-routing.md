---
release:
  harness: patch
  hub: patch
---

### Fixed

- The Hub takes turns between repositories when offering marked issues, while
  keeping each repository's priority and oldest-first ordering.
- Dispatchers report zero available slots while paused. The Hub also limits
  its offers to the room reported by a dispatcher with exhausted runners.
- An automatic offer expires after one minute when multiple hosts are
  granted the repository. The Hub favors a host that has not already let the
  offer expire and keeps the existing single-claim guarantee.
- A dispatcher reports its slots again when the Hub refused the report because
  the host's grant was just changing, so a pause that is over cannot keep the
  host without work.
