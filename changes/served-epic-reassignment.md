---
release: patch
---

### Fixed

- Reassigning a child of a served epic no longer interrupts the dispatch queue. The child's status and dependencies still count toward the epic's plan, and its assignment is read only from its own assignee's queue.
