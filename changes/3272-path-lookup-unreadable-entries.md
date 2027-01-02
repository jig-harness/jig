---
release:
  harness: patch
---

### Fixed

- Guarded drive-pass lookups for real `git`, `gh`, `glab`, and `hub` binaries now skip expected `PATH` misses (not found, no permission, not a directory, symlink loop, and on POSIX hosts non-executable files) and continue to the next `PATH` entry, while every other filesystem error (such as `EIO` or `ESTALE`) fails shim installation closed with the tool and path named rather than treating the tool as absent. **Consumer action:** none.
