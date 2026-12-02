---
release: patch
---

### Fixed

- When a stale worktree blocks a dispatcher launch, Jig replaces it if it can verify that the checkout is clean, idle, and fully merged into the remote base. If those checks fail, the dispatcher shows a need with the path and the reason it was kept.
