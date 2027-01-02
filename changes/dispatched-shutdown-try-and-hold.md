---
release:
  hub: patch
---

### Fixed

- A dispatched issue whose attempt ends at a host stop is offered again by itself
  after the returned try, even while an unallocated hold applies. A returned
  Linear issue must be unassigned and in the queue or backlog before it is
  offered again.
