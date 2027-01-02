---
release:
  harness: patch
  hub: patch
---

### Fixed

- Large source-binding registries can write signed checkpoints as multiple
  bounded files on GitHub. Binding writers reserve the last 100 commits of a
  history segment for checkpoint recovery and report when a checkpoint is due.
