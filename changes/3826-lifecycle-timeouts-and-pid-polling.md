---
release: patch
---

### Fixed

- The remaining multi-spawn plugin lifecycle and worktree upgrade tests now declare test timeouts sized to the sum of their child-process timeouts, and the launcher, foreground-wait, and fixture-scratch tests poll for written process ids and JSON readiness records instead of reading a newly created file once. **Consumer action:** none.
