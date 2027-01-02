---
release:
  harness: patch
---

### Fixed

- When Linear's OAuth endpoint is unavailable, bookkeeping reads can fall
  back to the personal key. Cancelling one read leaves shared token renewals
  and team visibility probes running for other callers. Assignment and state
  history use the personal key to read the actors' team membership.
