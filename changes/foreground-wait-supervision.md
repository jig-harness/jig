---
release: patch
---

### Fixed

- Foreground wait cancels the command and verifies that its process tree
  stopped if it cannot record the launch. It rejects invalid wait limits and
  checks process start identities so a reused process number cannot keep a
  previous launch marked as running.
