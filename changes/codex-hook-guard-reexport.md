---
release: patch
---

### Fixed

- The Codex turn-budget hook keeps running compatible guards in-process when
  the plugin is installed: `jig upgrade` writes a small re-export module beside
  the shim, and the shim imports that fixed module path. **Consumer action:**
  none.
