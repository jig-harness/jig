---
release: minor
---

### Added

- Use `jig send` with `answer --all --choose` and `--note` to give one ruling on parked questions that share a decision.

### Fixed

- Read parked review threads in batches so large drives can be answered within the existing deadline. `jig send rearm` skips answer history when checking the worktree.
