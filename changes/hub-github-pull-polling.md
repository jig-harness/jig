---
release:
  hub: patch
---

### Fixed

- The hosted Hub reads pulls waiting for repair before background reads in
  the same pass. A background quota wait leaves reserved reads eligible.
- The hosted Hub polls quiet drafts and pulls waiting for review less often.
  A pull or check delivery makes the pull due immediately. If a delivery or
  comparison change overtakes a shared read, the Hub reads that pull again in
  the same pass. A background quota wait leaves reserved reads eligible.
- When a shared GitHub query hits a server fault or a resource limit, the
  Hub can read the affected pulls individually. It puts off a failing pull's
  next poll while its neighbors continue.
