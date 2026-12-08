---
release: patch
---

### Fixed

- A refused re-drive of a converged pull request can run again when the head
  changes or when a conflict has a new base commit. `jig ask` names a standing
  refusal, and `jig send … rearm` can request a retry for a stale converged drive.
