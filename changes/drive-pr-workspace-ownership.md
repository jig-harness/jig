---
release:
  harness: patch
---

### Fixed

- `drive-pr` dependency refresh reports malformed workspace declarations, follows declaration symlinks to tracked repository files and checks their target chains for changes, and decides workspace membership from repository-relative tracked paths.
