---
release: patch
---

Fixes the changelog gate and the release tag planner for a changelog larger than 1 MiB.

### Fixed

- The changelog scripts read git's output whole past the 1 MiB default output buffer, so a large `CHANGELOG.md` is no longer reported as missing or read truncated. **Consumer action:** none.
