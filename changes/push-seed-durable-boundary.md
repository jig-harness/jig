---
release:
  hub: patch
breaks_older_readers: true
---

### Fixed

- A Hub restart after a failed Push seed seal keeps the captured seed
  boundary and baseline entries, so notices decided in between are not
  lost or replayed as backlog. The Hub pauses writes if it cannot capture
  the boundary and refuses a return to schema 7 while a capture is pending.
- Replaying a decision after a crash between the recovery log append and
  the local commit records its Push transition keys at the decision's
  serial using the decision's original time, even if readiness expired
  before restart. A device that subscribed later does not receive an older
  notice after the same work is edited.
- A failure to inspect a decision's Push transition keys refuses and rolls
  back that decision before it enters the recovery log instead of hiding
  the transition's first position.
