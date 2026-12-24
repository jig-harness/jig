---
release: patch
---

### Fixed

- A process keeps one identity for its whole life when the process table is first unreadable, so the locks, gc tokens, resource holders and fixture registrations it wrote still name the same process. **Consumer action:** none.
