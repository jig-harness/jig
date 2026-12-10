---
release: patch
---

Fixes the release tag planner and the release pull request check for a changelog larger than 1 MiB.

### Fixed

- The release tag planner and the release pull request check read git's output whole past the 1 MiB default output buffer, so a large `CHANGELOG.md` is no longer reported as unreadable, and the changelog scripts no longer accept a truncated read. **Consumer action:** none.
