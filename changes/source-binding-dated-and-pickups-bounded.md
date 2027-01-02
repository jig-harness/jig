---
release:
  harness: patch
  hub: patch
---

### Fixed

- A verified source binding now records the start of its verification pass as `verifiedAtMs`, not the time of its last read, so its age never understates the evidence it rests on.
- Pickups now wait at most 5 s for binding checks in one evaluation and leave a check that takes longer to a later one, which uses its answer, so one slow registry no longer holds the pickups of repositories whose bindings have answered.
