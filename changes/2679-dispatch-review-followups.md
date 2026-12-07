---
release: patch
---

### Fixed

- Resume interrupted webhook delivery scans from a checkpoint that remembers the attempts already covered.
- Apply the active freshness bound to pull requests with possible running drives, including when their comment listing exceeds the hub's copy limit.
- Show elapsed OpenCode Go usage windows as reset in the budget command, dispatch line and dashboard while preserving the readings for active windows.
