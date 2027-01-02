---
release:
  harness: patch
---

### Fixed

- Worktree collection recognizes a process that becomes a zombie during mount inspection. A live process whose mounts cannot be read still blocks collection.
