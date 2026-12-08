---
release: patch
---

### Fixed

- `jig dispatch check` rejects special files before reading them and applies the inline size limit to the target of an internal link. Git's line-ending conversion still works for unchanged files.
