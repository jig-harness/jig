---
release: minor
---

### Added

- The hub's storage holds the tables of its world view (one copy of pull
  requests and tracker issues, each fact with its source's version) and the
  operations that write and read them. Nothing applies deliveries to the copy
  or serves it yet. A hub applies the new migration when it starts.
- The hub deletes the copy of closed work 7 days after it closed, and keeps
  the record of a webhook delivery for as long as its body is not applied.
