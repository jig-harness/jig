---
release:
  harness: patch
---

### Fixed

- Deleting a rescue branch after a failed readback or a failed detach now runs
  outside the workspace open's deadline, so a readback or detach that fails as
  the deadline expires no longer leaves an unreported rescue branch behind in
  the clone. When removing that branch still fails, the failure names the
  rescue branch, its clone, and why it could not be removed.
