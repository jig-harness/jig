---
release:
  hub: patch
---

### Fixed

- The Hub acknowledges a tracked webhook as soon as its delivery and pending
  work are durable. The source scheduler processes the work independently of
  the sender's connection and resumes it after a restart. Redeliveries do not
  add the same work again, and failed writes return an error.
