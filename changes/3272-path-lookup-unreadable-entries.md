---
release: patch
---

### Fixed

- Guarded drive-pass lookups for real `git`, `gh`, `glab`, and `hub` binaries now skip inaccessible, non-directory, or otherwise unreadable `PATH` entries (and, on POSIX hosts, files the current user cannot execute) instead of failing with a filesystem error when an earlier `PATH` entry cannot be inspected. **Consumer action:** none.
