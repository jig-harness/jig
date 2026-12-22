---
release: patch
---

### Changed

- Clarified the `runtime` row in [CONFIGURATION.md](../plugin/CONFIGURATION.md#the-machines-dispatch-file)
  so readers know to omit `runtime` to inherit the platform default (`process`
  on Linux and macOS, `orca` elsewhere) and how to set `runtime: process` (also
  supported on x64 Windows) or `runtime: orca` explicitly. **Consumer action:**
  none.

### Fixed

- A worktree whose branch was deleted from origin is no longer judged busy
  because of a maintenance process the idle check itself started in it.
  **Consumer action:** none.
