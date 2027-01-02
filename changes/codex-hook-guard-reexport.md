---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The Codex turn-budget hook keeps running compatible guards in-process when
  the standalone harness is installed: its `jig install` and `jig upgrade` write a small re-export module beside
  the shim, and the shim imports that fixed module path. **Consumer action:**
  none.
