---
release:
  hub: patch
---

### Fixed

- A Hub on PostgreSQL no longer ends its start with `recovery-unavailable` when
  the server is slow to end a session that the same start had just closed. It
  waits a second and tries again, as it already did while that session was still
  there. A Hub that started meanwhile still keeps the store, and a start still
  ends after 20 minutes at the latest. **Consumer action:** none.
- A Hub with `recoveryCopyPath` whose recovery log or synchronous copy cannot be
  looked at, for example in a directory without permission, now names the path
  and says `log-unavailable` rather than only `internal-defect`. **Consumer
  action:** none.
