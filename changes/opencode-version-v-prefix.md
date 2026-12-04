---
release: patch
---

### Fixed

- A dispatched OpenCode pass no longer stops before it starts with "could not
  read an OpenCode version": the version check now reads the `v`-prefixed
  version `opencode --version` prints (`opencode v2.4.4`), as well as a bare
  one. The `2.4.4` minimum and the `2.x` bound apply to both forms alike, and
  a version run into another word (`rev2.4.4`) is still refused.
