---
release: patch
---

### Fixed

- Scheduled garbage collection can now retire finished process-runtime worktrees that contain ignored working files under `.context/`. Records for failed tracker writes, facet restoration, and unposted scout findings still keep the worktree in place.
- Scheduled garbage collection collects on any day when the home filesystem has less than 400 GiB available by default. Set `gc.min_free_bytes` to `0` for collection on the configured weekday only.
