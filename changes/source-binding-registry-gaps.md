---
release:
  harness: patch
  hub: patch
---

### Fixed

- A tracker namespace needs an explicit record to prove it is unmanaged. Registry writers can enroll a tracker or carry over existing history into an empty registry.
- GitHub registries require a repository record when GitHub cannot prove its transfer history. The repository lookup checks both the repository and current owner.
- Source-binding mutations accept a stop signal and read back an interrupted branch update before reporting the result. The local Git adapter reports no branch protection because `receive.*` settings do not govern direct ref writes.
